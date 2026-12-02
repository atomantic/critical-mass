// @ts-check
/**
 * Parser messages may quote credential-bearing input. Build a fresh error
 * from safe metadata only; never retain the original message, stack or cause.
 * @param {Error & {code?: string}} error
 * @param {string} file - Logical file identifier supplied by the reader
 * @param {string} [source] - Optional source text used only to map a parser offset
 * @returns {Error & {code?: string}}
 */
const jsonReadError = (error, file, source) => {
  const invalidJson = error instanceof SyntaxError;
  const code = invalidJson ? 'ERR_INVALID_JSON'
    : /^E[A-Z0-9_]+$/.test(error.code || '') ? error.code : 'ERR_JSON_READ';
  let position = '';
  if (invalidJson) {
    // Keep only numeric parser metadata. The surrounding native message can
    // include source text, so it must never be retained in the diagnostic.
    const nativePosition = error.message.match(/\bat position (\d+)(?: \(line (\d+) column (\d+)\))?$/);
    if (nativePosition) {
      const [, offset, nativeLine, nativeColumn] = nativePosition;
      if (nativeLine && nativeColumn) {
        position = ` at line ${nativeLine}, column ${nativeColumn}`;
      } else if (source !== undefined) {
        const prefix = source.slice(0, Number(offset));
        const lines = prefix.split('\n');
        position = ` at line ${lines.length}, column ${lines[lines.length - 1].length + 1}`;
      } else {
        position = ` at position ${offset}`;
      }
    }
  }
  return Object.assign(new Error(`${file}: ${invalidJson ? `invalid JSON${position}` : 'unable to read JSON'} (${code})`), { code });
};

module.exports = { jsonReadError };
