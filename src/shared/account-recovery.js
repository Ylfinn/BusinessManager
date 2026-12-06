// Keep local and cloud security answers normalized identically. Never log answers.
function normalizeSecurityAnswer(value) {
  return String(value || '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('zh-CN');
}

function validateSecurityQuestion(value) {
  const question = typeof value === 'string' ? value.trim() : '';
  if (question.length < 4 || question.length > 80 || /[\u0000-\u001f\u007f]/.test(question)) {
    throw Object.assign(new Error('INVALID_SECURITY_QUESTION: 密保问题需为 4-80 个字符。'), { code: 'INVALID_SECURITY_QUESTION', status: 400 });
  }
  return question;
}

function validateSecurityAnswer(value) {
  const answer = typeof value === 'string' ? normalizeSecurityAnswer(value) : '';
  if (answer.length < 2 || answer.length > 80) {
    throw Object.assign(new Error('INVALID_SECURITY_ANSWER: 密保答案需为 2-80 个字符。'), { code: 'INVALID_SECURITY_ANSWER', status: 400 });
  }
  return answer;
}

module.exports = { normalizeSecurityAnswer, validateSecurityQuestion, validateSecurityAnswer };
