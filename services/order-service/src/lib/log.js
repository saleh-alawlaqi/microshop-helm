// Tiny structured (JSON-lines) logger. One line per event, easy to grep or ship to a log stack.
function makeLogger(service) {
  const write = (level, msg, extra = {}) => {
    if (process.env.LOG_LEVEL === 'silent') return;
    const line = JSON.stringify({ ts: new Date().toISOString(), level, service, msg, ...extra });
    (level === 'error' ? process.stderr : process.stdout).write(line + '\n');
  };
  return {
    info: (msg, extra) => write('info', msg, extra),
    warn: (msg, extra) => write('warn', msg, extra),
    error: (msg, extra) => write('error', msg, extra),
  };
}

module.exports = { makeLogger };
