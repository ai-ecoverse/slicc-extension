const RANGE = /^bytes=(\d*)-(\d*)$/;

export function span(header, size) {
  const match = RANGE.exec(String(header).trim());
  if (!match || (match[1] === '' && match[2] === '')) return null;
  if (match[1] === '') {
    const tail = Math.min(Number(match[2]), size);
    return tail > 0 ? { start: size - tail, end: size - 1 } : { unsatisfiable: true };
  }
  const start = Number(match[1]);
  const end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1);
  if (start >= size || end < start) return { unsatisfiable: true };
  return { start, end };
}

export function ranged(request, file) {
  const size = file.size;
  const head = request.method === 'HEAD';
  const asked = request.headers.get('range');
  const whole = { 'accept-ranges': 'bytes', 'content-length': String(size) };
  const wanted = asked ? span(asked, size) : null;
  if (!wanted) return { status: 200, body: head ? null : file, headers: whole };
  if (wanted.unsatisfiable)
    return { status: 416, body: null, headers: { 'content-range': `bytes */${size}` } };
  const { start, end } = wanted;
  return {
    status: 206,
    body: head ? null : file.slice(start, end + 1),
    headers: {
      'accept-ranges': 'bytes',
      'content-length': String(end - start + 1),
      'content-range': `bytes ${start}-${end}/${size}`,
    },
  };
}
