// The one way this page writes a time: the viewer's own time zone, with the date when it is not today
export function formatTime(ts) {
  if (!ts) return '-';
  const date = new Date(Number(ts));
  return date.toDateString() === new Date().toDateString()
    ? date.toLocaleTimeString()
    : date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

// Reports are written on the server, which only knows UTC
export function localizeTimes(text) {
  return text.replace(/\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?Z/g, (iso) => formatTime(Date.parse(iso)));
}
