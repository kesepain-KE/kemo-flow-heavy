use super::*;
use tokio::io::AsyncRead;

/// 缓冲归会话所有。select! 取消一次等待不会丢失已消费的半行。
#[derive(Debug)]
pub(super) struct Lines<R> {
    input: BufReader<R>,
    partial: Vec<u8>,
}

impl<R: AsyncRead + Unpin> Lines<R> {
    pub fn new(input: R) -> Self {
        Self {
            input: BufReader::new(input),
            partial: Vec::new(),
        }
    }
}

pub(super) async fn read_line<R: AsyncRead + Unpin>(
    reader: &mut Lines<R>,
    max: u64,
) -> Result<Option<String>, ExecutorFailure> {
    loop {
        let data = reader.input.fill_buf().await.map_err(|e| {
            ExecutorFailure::new(
                ExecutorErrorCode::ProtocolError,
                format!("读取执行器输出失败：{e}"),
            )
        })?;
        if data.is_empty() {
            if reader.partial.is_empty() {
                return Ok(None);
            }
            break;
        }
        let newline = data.iter().position(|b| *b == b'\n');
        let n = newline.map_or(data.len(), |i| i + 1);
        if reader.partial.len() as u64 > max || n as u64 > max - reader.partial.len() as u64 {
            return Err(ExecutorFailure::new(
                ExecutorErrorCode::ProtocolError,
                format!("执行器单行消息超过上限 {max} 字节"),
            ));
        }
        reader.partial.extend_from_slice(&data[..n]);
        reader.input.consume(n);
        if newline.is_some() {
            break;
        }
    }
    let line = String::from_utf8_lossy(&reader.partial)
        .trim_end()
        .to_owned();
    reader.partial.clear();
    Ok(Some(line))
}

pub(super) async fn read_stderr_line(
    reader: &mut Option<Lines<ChildStderr>>,
    max: u64,
) -> Result<Option<String>, ExecutorFailure> {
    let Some(input) = reader.as_mut() else {
        return Ok(None);
    };
    loop {
        match read_line(input, max).await? {
            Some(line) if line.is_empty() => continue,
            other => return Ok(other),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn fragmented_utf8_survives_select_and_eof() {
        let (mut tx, rx) = tokio::io::duplex(128);
        let mut lines = Lines::new(rx);
        let message = r#"{"value":"分片"}"#;
        for chunk in message.as_bytes().chunks(4) {
            tx.write_all(chunk).await.unwrap();
            assert!(
                tokio::time::timeout(Duration::from_millis(35), read_line(&mut lines, 64))
                    .await
                    .is_err()
            );
        }
        tx.write_all(b"\r\n\nend").await.unwrap();
        drop(tx);
        for expected in [Some(message), Some(""), Some("end"), None] {
            assert_eq!(
                read_line(&mut lines, 64).await.unwrap().as_deref(),
                expected
            );
        }
    }
    #[tokio::test]
    async fn never_buffer_past_limit() {
        let (mut tx, rx) = tokio::io::duplex(128);
        let mut lines = Lines::new(rx);
        tx.write_all(b"12345678").await.unwrap();
        assert!(
            tokio::time::timeout(Duration::from_millis(20), read_line(&mut lines, 8))
                .await
                .is_err()
        );
        tx.write_all(b"9").await.unwrap();
        assert!(read_line(&mut lines, 8).await.is_err());
        assert_eq!(lines.partial.len(), 8);
    }
}
