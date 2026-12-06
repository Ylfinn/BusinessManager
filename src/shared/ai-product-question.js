'use strict';
// Recognize catalog dimensions only; this never supplies permissions or SQL.
function productDimensions(question, colors = []) {
  const value = String(question || '').trim();
  const sizes = [...value.matchAll(/(?:长度|尺寸|尺码)\s*[：:]?\s*(\d{1,3}(?:\.\d+)?)|(?<![\d.])(\d{1,3}(?:\.\d+)?)\s*(?:英寸|寸|inch(?:es)?\b|[″"])/gi)]
    .map(match => String(Number(match[1] || match[2])));
  const uniqueSizes = [...new Set(sizes)];
  if (uniqueSizes.length > 1) throw Object.assign(new Error('请一次指定一个长度，或分别查询后对比。'), { code: 'AI_PRODUCT_CONFIRMATION_REQUIRED' });
  const matches = [...new Set(colors.map(color=>String(color ?? '').trim()).filter(Boolean))].filter(color => {
    const escaped = color.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const named = new RegExp('(?:色号|颜色)\\s*[：:]?\\s*(?:为|是)?\\s*' + escaped + '(?![A-Za-z0-9/])', 'i');
    // Numeric dye codes must be qualified, so a date/length cannot select color.
    return named.test(value) || (!/^\d+$/.test(color) && new RegExp('(?<![A-Za-z0-9/])' + escaped + '(?![A-Za-z0-9/])', 'i').test(value));
  });
  // Keep explicitly supplied dye codes even when absent from catalog hints.
  // Ignoring an unknown code would silently query every color in the family.
  for(const match of value.matchAll(/(?:色号|颜色)\s*[：:]?\s*(?:为|是)?\s*(#?[A-Za-z0-9]+(?:[/-][A-Za-z0-9]+)*)/gi)) {
    if(!matches.some(color=>color.toLowerCase()===match[1].toLowerCase()))matches.push(match[1]);
  }
  if (matches.length > 1) throw Object.assign(new Error('问题中有多个色号，请明确一个色号或分别查询。'), { code: 'AI_PRODUCT_CONFIRMATION_REQUIRED' });
  return { ...(uniqueSizes.length ? { size: uniqueSizes[0] } : {}), ...(matches.length ? { color: matches[0] } : {}) };
}
module.exports = { productDimensions };
