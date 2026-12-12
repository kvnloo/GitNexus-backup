import assert from 'node:assert/strict';

// Clang and swiftc locate tokens in UTF-8 bytes. Repository reports use
// one-based line numbers and zero-based UTF-16 columns, including tabs.
export function sourcePositions(bytes) {
  const starts = [0];
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 10) starts.push(i + 1);
  }
  return (offset) => {
    assert.ok(
      Number.isSafeInteger(offset) && offset >= 0 && offset <= bytes.length,
      'Invalid compiler byte offset ' + offset,
    );
    assert.ok(
      offset === bytes.length || (bytes[offset] & 0xc0) !== 0x80,
      'Position inside a UTF-8 code point',
    );
    const line = starts.findLastIndex((start) => start <= offset);
    return line + 1 + ':' + bytes.toString('utf8', starts[line], offset).length;
  };
}
