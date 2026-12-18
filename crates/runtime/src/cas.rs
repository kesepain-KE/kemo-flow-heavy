//! 内容寻址存储（CAS）：按 sha256 去重保存字节、JSON 与执行器产出的资产。
//!
//! 布局：`<root>/blobs/sha256/ab/<hex>`（原始字节）与 `<root>/objects/sha256/ab/<hex>`
//! （规范化 JSON）。只写不可变内容；同一内容重复写入是幂等的。

use std::collections::BTreeMap;
use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use kemo_contracts::data::{AssetRef, DataType, DataValue};
use kemo_contracts::executor::{MaterializedAsset, StagedFile};

use crate::error::{Result, RuntimeError};

/// `asset_id` 前缀。
pub const SHA256_PREFIX: &str = "sha256:";

/// 一个 blob 的内容摘要。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BlobRef {
    pub sha256: String,
    pub size_bytes: u64,
}

/// 物化后的媒体产物：带上所属输出端口与文件名，供 `node.artifact` 事件与预览使用。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MaterializedArtifact {
    pub port_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_name: Option<String>,
    pub asset: MaterializedAsset,
}

/// 内容寻址存储。
#[derive(Debug, Clone)]
pub struct ContentStore {
    root: PathBuf,
}

#[derive(Default)]
pub(crate) struct StagedInputs {
    pub assets: BTreeMap<String, MaterializedAsset>,
    files: Vec<tempfile::TempPath>,
}

impl ContentStore {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    fn blobs_dir(&self) -> PathBuf {
        self.root.join("blobs").join("sha256")
    }

    fn objects_dir(&self) -> PathBuf {
        self.root.join("objects").join("sha256")
    }

    /// 计算字节的 sha256（小写 hex）。
    pub fn digest(bytes: &[u8]) -> String {
        let mut hasher = Sha256::new();
        hasher.update(bytes);
        Self::digest_hex(hasher)
    }

    fn digest_hex(hasher: Sha256) -> String {
        hasher
            .finalize()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect()
    }

    /// 判断字符串是否是合法的 sha256 hex。
    pub fn valid_digest(value: &str) -> bool {
        value.len() == 64
            && value
                .chars()
                .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
    }

    fn hash_to_id(sha256: &str) -> Result<String> {
        if !Self::valid_digest(sha256) {
            return Err(RuntimeError::Cas(format!("非法 sha256：{sha256}")));
        }
        Ok(format!("{SHA256_PREFIX}{sha256}"))
    }

    pub fn write_bytes(&self, bytes: &[u8]) -> Result<BlobRef> {
        let sha256 = Self::digest(bytes);
        let path = self.blob_path(&sha256)?;
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|error| RuntimeError::io(parent, error))?;
        }
        if !path.exists() {
            let temporary = path.with_extension("tmp");
            fs::write(&temporary, bytes).map_err(|error| RuntimeError::io(&temporary, error))?;
            fs::rename(&temporary, &path).map_err(|error| RuntimeError::io(&path, error))?;
        }
        Ok(BlobRef {
            sha256,
            size_bytes: bytes.len() as u64,
        })
    }

    pub fn write_file(&self, path: &Path) -> Result<BlobRef> {
        let bytes = fs::read(path).map_err(|error| RuntimeError::io(path, error))?;
        self.write_bytes(&bytes)
    }

    pub fn write_json(&self, value: &Value) -> Result<BlobRef> {
        let bytes = serde_json::to_vec(value).map_err(RuntimeError::Json)?;
        let sha256 = Self::digest(&bytes);
        let path = self.object_path(&sha256)?;
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|error| RuntimeError::io(parent, error))?;
        }
        if !path.exists() {
            let temporary = path.with_extension("tmp");
            fs::write(&temporary, bytes).map_err(|error| RuntimeError::io(&temporary, error))?;
            fs::rename(&temporary, &path).map_err(|error| RuntimeError::io(&path, error))?;
        }
        Ok(BlobRef {
            sha256,
            size_bytes: value.to_string().len() as u64,
        })
    }

    fn blob_path(&self, sha256: &str) -> Result<PathBuf> {
        if !Self::valid_digest(sha256) {
            return Err(RuntimeError::Cas(format!("非法 sha256：{sha256}")));
        }
        Ok(self.blobs_dir().join(&sha256[..2]).join(sha256))
    }

    fn object_path(&self, sha256: &str) -> Result<PathBuf> {
        if !Self::valid_digest(sha256) {
            return Err(RuntimeError::Cas(format!("非法 sha256：{sha256}")));
        }
        Ok(self.objects_dir().join(&sha256[..2]).join(sha256))
    }

    /// 返回已入库字节内容的磁盘路径（调用方负责存在性检查）。
    pub fn blob_file(&self, sha256: &str) -> Result<PathBuf> {
        self.blob_path(sha256)
    }

    /// 删除 CAS 实体；返回是否实际删除了文件。
    pub fn delete_blob(&self, sha256: &str) -> Result<bool> {
        let path = self.blob_path(sha256)?;
        match fs::remove_file(&path) {
            Ok(()) => Ok(true),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(err) => Err(RuntimeError::io(&path, err)),
        }
    }

    pub fn blob_exists(&self, sha256: &str) -> bool {
        self.blob_path(sha256).is_ok_and(|path| path.is_file())
    }

    pub fn read_bytes(&self, sha256: &str) -> Result<Vec<u8>> {
        let path = self.blob_path(sha256)?;
        fs::read(&path).map_err(|error| RuntimeError::io(path, error))
    }

    /// 只校验时按块读取，避免在恢复大文件时分配整份内容。
    pub fn verify_blob(&self, sha256: &str) -> Result<u64> {
        let path = self.blob_path(sha256)?;
        let mut file = fs::File::open(&path).map_err(|err| RuntimeError::io(&path, err))?;
        let mut hasher = Sha256::new();
        let mut bytes = [0u8; 32768];
        let mut size = 0;
        loop {
            let n = file
                .read(&mut bytes)
                .map_err(|err| RuntimeError::io(&path, err))?;
            if n == 0 {
                break;
            }
            hasher.update(&bytes[..n]);
            size += n as u64;
        }
        if Self::digest_hex(hasher) != sha256 {
            return Err(RuntimeError::Cas("资产摘要不匹配".into()));
        }
        Ok(size)
    }

    /// 读取文件并校验摘要（防篡改）。
    pub fn read_verified(&self, sha256: &str) -> Result<Vec<u8>> {
        let bytes = self.read_bytes(sha256)?;
        let actual = Self::digest(&bytes);
        if actual != sha256 {
            return Err(RuntimeError::Cas(format!(
                "内容摘要不匹配：期望 {sha256}，实际 {actual}"
            )));
        }
        Ok(bytes)
    }

    pub fn read_json(&self, sha256: &str) -> Result<Value> {
        let path = self.object_path(sha256)?;
        let bytes = fs::read(&path).map_err(|error| RuntimeError::io(path, error))?;
        serde_json::from_slice(&bytes).map_err(RuntimeError::Json)
    }

    pub fn asset_id(sha256: &str) -> Result<String> {
        Self::hash_to_id(sha256)
    }

    /// 仅物化连到当前节点的文件；临时副本与 CAS 隔离，生命周期由调用方持有。
    pub(crate) fn stage_inputs(
        &self,
        inputs: &BTreeMap<String, Vec<DataValue>>,
        temp_dir: &Path,
    ) -> Result<StagedInputs> {
        let mut staged = StagedInputs::default();
        for input in inputs
            .values()
            .flatten()
            .filter(|v| v.data_type == DataType::File)
        {
            let Some(value) = input.value.as_ref().filter(|v| !v.is_null()) else {
                continue;
            };
            let asset: AssetRef =
                serde_json::from_value(value.clone()).map_err(RuntimeError::Json)?;
            let digest = asset
                .asset_id
                .strip_prefix(SHA256_PREFIX)
                .filter(|s| Self::valid_digest(s))
                .ok_or_else(|| RuntimeError::Cas("文件输入的资产 ID 不合法".into()))?;
            if staged.assets.contains_key(&asset.asset_id) {
                continue;
            }
            let source = self.blob_path(digest)?;
            let dir = std::path::absolute(temp_dir).map_err(|e| RuntimeError::io(temp_dir, e))?;
            let mut copy =
                tempfile::NamedTempFile::new_in(&dir).map_err(|e| RuntimeError::io(&dir, e))?;
            let mut reader = fs::File::open(&source).map_err(|e| RuntimeError::io(&source, e))?;
            let mut hash = Sha256::new();
            let mut buffer = [0; 8192];
            let mut size = 0;
            loop {
                let n = reader
                    .read(&mut buffer)
                    .map_err(|e| RuntimeError::io(&source, e))?;
                if n == 0 {
                    break;
                }
                hash.update(&buffer[..n]);
                std::io::Write::write_all(&mut copy, &buffer[..n])
                    .map_err(|e| RuntimeError::io(copy.path(), e))?;
                size += n as u64;
            }
            if Self::digest_hex(hash) != digest {
                return Err(RuntimeError::Cas("文件输入的资产摘要不匹配".into()));
            }
            staged.assets.insert(
                asset.asset_id.clone(),
                MaterializedAsset {
                    path: copy.path().to_string_lossy().into_owned(),
                    sha256: Some(digest.into()),
                    mime_type: asset.mime_type,
                    size_bytes: Some(size),
                },
            );
            staged.files.push(copy.into_temp_path());
        }
        Ok(staged)
    }

    /// 把执行器声明的暂存文件导入 CAS，返回资产引用。
    ///
    /// `staged_file` 必须是 `output_dir` 内的相对路径（拒绝 `..`/绝对路径/符号链接逃逸）。
    pub fn import_staged_file(&self, output_dir: &Path, staged: &StagedFile) -> Result<AssetRef> {
        let relative = Path::new(&staged.staged_file);
        ensure_relative(relative)?;
        let output_dir =
            fs::canonicalize(output_dir).map_err(|error| RuntimeError::io(output_dir, error))?;
        let candidate = output_dir.join(relative);
        let real =
            fs::canonicalize(&candidate).map_err(|error| RuntimeError::io(&candidate, error))?;
        if !real.starts_with(&output_dir) {
            return Err(RuntimeError::Cas(format!(
                "暂存文件越出输出目录：{}",
                staged.staged_file
            )));
        }
        if !real.is_file() {
            return Err(RuntimeError::Cas(format!(
                "暂存文件不存在：{}",
                staged.staged_file
            )));
        }
        let blob = self.write_file(&real)?;
        let asset_id = Self::asset_id(&blob.sha256)?;
        Ok(AssetRef {
            asset_id,
            mime_type: staged.mime_type.clone(),
            size_bytes: Some(blob.size_bytes),
            file_name: staged.file_name.clone().or_else(|| {
                relative
                    .file_name()
                    .map(|name| name.to_string_lossy().into_owned())
            }),
            metadata: staged.metadata.clone(),
        })
    }

    /// 运行结果物化：把媒体端口的 `StagedFile` 改写为 `AssetRef`，返回 [`MaterializedAsset`]。
    ///
    /// 非媒体端口原样返回；媒体端口出现非法值会报 `INVALID_OUTPUT`。
    pub fn materialize_outputs(
        &self,
        output_dir: &Path,
        outputs: &mut BTreeMap<String, Vec<DataValue>>,
    ) -> Result<Vec<MaterializedArtifact>> {
        let mut artifacts = Vec::new();
        for (port_id, values) in outputs.iter_mut() {
            for value in values.iter_mut() {
                if !value.data_type.is_media() {
                    continue;
                }
                let Some(raw) = value.value.clone() else {
                    return Err(RuntimeError::Executor(format!(
                        "媒体端口 {port_id} 的输出缺少 value"
                    )));
                };
                // 已存在的资产可以直接引用（AssetRef 透传），不必重新暂存。
                if raw.get("staged_file").is_none() {
                    let reference: AssetRef =
                        serde_json::from_value(raw.clone()).map_err(|error| {
                            RuntimeError::Executor(format!(
                                "媒体端口 {port_id} 的输出必须是 StagedFile 或 AssetRef：{error}"
                            ))
                        })?;
                    let sha256 = reference
                        .asset_id
                        .trim_start_matches(SHA256_PREFIX)
                        .to_string();
                    if !self.blob_exists(&sha256) {
                        return Err(RuntimeError::Executor(format!(
                            "媒体端口 {port_id} 引用的资产不存在：{}",
                            reference.asset_id
                        )));
                    }
                    artifacts.push(MaterializedArtifact {
                        port_id: port_id.clone(),
                        file_name: reference.file_name.clone(),
                        asset: MaterializedAsset {
                            path: reference.asset_id.clone(),
                            sha256: Some(sha256),
                            mime_type: reference.mime_type.clone(),
                            size_bytes: reference.size_bytes,
                        },
                    });
                    value.value =
                        Some(serde_json::to_value(&reference).map_err(RuntimeError::Json)?);
                    continue;
                }
                let staged: StagedFile = serde_json::from_value(raw.clone()).map_err(|error| {
                    RuntimeError::Executor(format!(
                        "媒体端口 {port_id} 的输出必须是 StagedFile：{error}"
                    ))
                })?;
                let asset = self.import_staged_file(output_dir, &staged)?;
                artifacts.push(MaterializedArtifact {
                    port_id: port_id.clone(),
                    file_name: asset.file_name.clone(),
                    asset: MaterializedAsset {
                        path: asset.asset_id.clone(),
                        sha256: Some(asset.asset_id.trim_start_matches(SHA256_PREFIX).to_string()),
                        mime_type: asset.mime_type.clone(),
                        size_bytes: asset.size_bytes,
                    },
                });
                value.value = Some(serde_json::to_value(&asset).map_err(RuntimeError::Json)?);
            }
        }
        Ok(artifacts)
    }
}

/// 拒绝绝对路径、盘符与 `..`。
pub fn ensure_relative(path: &Path) -> Result<()> {
    if path.as_os_str().is_empty() {
        return Err(RuntimeError::Cas("暂存文件路径不能为空".to_string()));
    }
    if path.is_absolute() {
        return Err(RuntimeError::Cas(format!(
            "暂存文件必须是相对路径：{}",
            path.display()
        )));
    }
    for component in path.components() {
        match component {
            Component::Normal(_) | Component::CurDir => {}
            Component::ParentDir => {
                return Err(RuntimeError::Cas(format!(
                    "暂存文件路径不能包含 `..`：{}",
                    path.display()
                )))
            }
            Component::RootDir | Component::Prefix(_) => {
                return Err(RuntimeError::Cas(format!(
                    "暂存文件路径不能越出输出目录：{}",
                    path.display()
                )))
            }
        }
    }
    Ok(())
}

/// 计算文件大小（流式，避免把大文件整体读入内存后再计算大小）。
pub fn file_size(path: &Path) -> Result<u64> {
    let metadata = fs::metadata(path).map_err(|error| RuntimeError::io(path, error))?;
    Ok(metadata.len())
}

/// 读取有上限的字节数（防止执行器输出过大）。
pub fn read_limited(path: &Path, max_bytes: u64) -> Result<Vec<u8>> {
    let mut file = fs::File::open(path).map_err(|error| RuntimeError::io(path, error))?;
    let metadata = file
        .metadata()
        .map_err(|error| RuntimeError::io(path, error))?;
    if metadata.len() > max_bytes {
        return Err(RuntimeError::Cas(format!(
            "文件超过大小上限 {max_bytes} 字节：{}",
            path.display()
        )));
    }
    let mut buffer = Vec::with_capacity(metadata.len() as usize);
    file.read_to_end(&mut buffer)
        .map_err(|error| RuntimeError::io(path, error))?;
    Ok(buffer)
}

/// 媒体端口判定（供 engine 使用）。
pub fn is_media_type(data_type: DataType) -> bool {
    data_type.is_media()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> (ContentStore, PathBuf) {
        let root = std::env::temp_dir().join(format!("kemo_cas_test_{}", uuid::Uuid::new_v4()));
        (ContentStore::new(root.join("cas")), root)
    }

    #[test]
    fn deduplicates_bytes() {
        let (store, root) = store();
        let first = store.write_bytes(b"hello").unwrap();
        let second = store.write_bytes(b"hello").unwrap();
        assert_eq!(first, second);
        assert_eq!(first.size_bytes, 5);
        assert!(store.blob_exists(&first.sha256));
        assert_eq!(store.read_verified(&first.sha256).unwrap(), b"hello");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn imports_staged_file_and_rewrites_outputs() {
        let (store, root) = store();
        let output_dir = root.join("outputs");
        fs::create_dir_all(&output_dir).unwrap();
        fs::write(output_dir.join("result.txt"), "资产内容").unwrap();

        let mut outputs = BTreeMap::new();
        outputs.insert(
            "file".to_string(),
            vec![DataValue {
                data_type: DataType::File,
                custom_type: None,
                dimension: kemo_contracts::data::Dimension::Single,
                value: Some(serde_json::json!({
                    "staged_file": "result.txt",
                    "mime_type": "text/plain",
                    "file_name": "结果.txt"
                })),
            }],
        );
        let artifacts = store
            .materialize_outputs(&output_dir, &mut outputs)
            .unwrap();
        assert_eq!(artifacts.len(), 1);
        assert_eq!(artifacts[0].port_id, "file");
        assert_eq!(artifacts[0].file_name.as_deref(), Some("结果.txt"));
        assert_eq!(artifacts[0].asset.mime_type.as_deref(), Some("text/plain"));
        let rewritten = outputs["file"][0].value.as_ref().unwrap();
        assert_eq!(rewritten["file_name"], "结果.txt");
        let asset_id = rewritten["asset_id"].as_str().unwrap();
        assert!(asset_id.starts_with(SHA256_PREFIX));
        assert_eq!(
            store
                .read_verified(asset_id.trim_start_matches(SHA256_PREFIX))
                .unwrap(),
            "资产内容".as_bytes()
        );
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn file_inputs_are_verified_isolated_and_scoped() {
        let (store, root) = store();
        let blob = store.write_bytes(b"word").unwrap();
        let id = ContentStore::asset_id(&blob.sha256).unwrap();
        let input = DataValue {
            data_type: DataType::File,
            custom_type: None,
            dimension: kemo_contracts::data::Dimension::Single,
            value: Some(
                serde_json::json!({"asset_id": id, "file_name": "../outside", "size_bytes": 1}),
            ),
        };
        let inputs = BTreeMap::from([("source".into(), vec![input.clone(), input])]);
        let staged = store.stage_inputs(&inputs, &root).unwrap();
        assert_eq!(staged.assets.len(), 1);
        assert_eq!(staged.assets[&id].size_bytes, Some(4));
        let copy = PathBuf::from(&staged.assets[&id].path);
        assert_eq!(copy.parent(), Some(root.as_path()));
        assert_eq!(fs::read(&copy).unwrap(), b"word");
        fs::write(&copy, b"changed").unwrap();
        assert_eq!(store.read_verified(&blob.sha256).unwrap(), b"word");
        drop(staged);
        assert!(!copy.exists());
        fs::write(store.blob_path(&blob.sha256).unwrap(), b"tampered").unwrap();
        assert!(store.stage_inputs(&inputs, &root).is_err());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn rejects_staged_file_escape() {
        let (store, root) = store();
        let output_dir = root.join("outputs");
        fs::create_dir_all(&output_dir).unwrap();
        let staged = StagedFile {
            staged_file: "../outside.txt".to_string(),
            mime_type: None,
            file_name: None,
            metadata: None,
        };
        assert!(store.import_staged_file(&output_dir, &staged).is_err());
        let _ = fs::remove_dir_all(root);
    }
}
