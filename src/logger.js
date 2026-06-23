/**
 * Tiny structured logger. One line per event, timestamped to the millisecond.
 * Writes to stderr for warnings/errors and stdout for info so a CI runner can
 * split them if needed.
 */
function ts() {
  const d = new Date();
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return (
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.` +
    `${pad(d.getMilliseconds(), 3)}`
  );
}

const info  = (...a) => console.log(`[${ts()}] INFO `, ...a);
const warn  = (...a) => console.warn(`[${ts()}] WARN `, ...a);
const error = (...a) => console.error(`[${ts()}] ERROR`, ...a);

module.exports = { info, warn, error };
