const PREFIX = 'There was an error invoking the function - ';

// Forge puts this in front of every error a resolver throws
export function errorText(err, fallback) {
  const text = err?.message || '';
  return (text.startsWith(PREFIX) ? text.slice(PREFIX.length) : text) || fallback;
}
