// Canonicalize before the seller previews a rule and when rendering old rules.
export function normalizeFunPayTemplate(text) {
  return text.replace(/\\?\*(?:название(?:\s+(?:товара|лота|предложения))?(?:\s+из\s+описания)?|товар)\\?\*|\\?\*ссылка(?:\s+на\s+заказ)?(?:\\?\*|(?=$|[\s.,!?]))|\$(?:title|product|order|link|stars|status|commands?)(?![\p{L}\d_])/giu, token => {
    const key = token.toLowerCase().replace(/[\\*]/g, '');
    if (key.startsWith('ссылка') || key === '$link') return '$order';
    if (!key.startsWith('$') || key === '$title') return '$product';
    return key;
  });
}
