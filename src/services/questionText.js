export function questionLines(value) {
  if (typeof value !== 'string') throw Object.assign(new Error('Enter questions as text.'),{status:400});
  const lines = [...new Set(value.split(/\r?\n/).map(line=>line.trim()).filter(Boolean))];
  if (lines.length > 100 || lines.some(line=>line.length > 2000)) throw Object.assign(new Error('Use up to 100 questions per entry and 2,000 characters per question.'),{status:400});
  return lines;
}
