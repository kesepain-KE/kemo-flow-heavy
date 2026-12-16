export function sendStream(res, response, deltas) {
  res.setHeader('content-type', 'text/event-stream')
  let sequence = 0
  function emit(type, data) {
    const event = { type, request_id: response.request_id, response_id: 'resp_test',
      previous_sequence: sequence ? sequence - 1 : null, sequence: sequence++, ...data }
    res.write('event: ' + type + '\ndata: ' + JSON.stringify(event) + '\n\n')
  }
  emit('response.created', {})
  for (const delta of deltas) emit('output_text.delta', { delta })
  emit('response.completed', { response })
  res.end()
}
