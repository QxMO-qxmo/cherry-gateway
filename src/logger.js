const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

export function createLogger(level = 'info') {
  const threshold = LEVELS[level] ?? LEVELS.info;
  const emit = (name, stream) => (message, ...rest) => {
    if (LEVELS[name] < threshold) return;
    const line = `[${new Date().toISOString()}] ${name.toUpperCase()} ${message}`;
    if (rest.length > 0) stream(line, ...rest);
    else stream(line);
  };
  return {
    debug: emit('debug', console.debug.bind(console)),
    info: emit('info', console.log.bind(console)),
    warn: emit('warn', console.warn.bind(console)),
    error: emit('error', console.error.bind(console))
  };
}
