// D1 limits a LIKE/GLOB pattern to 50 UTF-8 bytes. Preserve all previously
// accepted LIKE searches; long keywords, which formerly failed at D1, use a
// literal substring search without truncating Chinese account/product names.
export function cloudSearchTerm(search) {
  const text = String(search || ''), pattern = `%${text}%`;
  const useLike = new TextEncoder().encode(pattern).byteLength <= 50;
  return {
    value: useLike ? pattern : text,
    sql: column => useLike ? `${column} LIKE ?` : `instr(lower(${column}), lower(?)) > 0`
  };
}
