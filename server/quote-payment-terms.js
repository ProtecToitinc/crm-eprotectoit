'use strict';

const fail = (message, status = 409) => Object.assign(new Error(message), { status, publicMessage: true });
function cents(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 600000) return null;
  const n = Math.round(value * 100);
  return Math.abs(value * 100 - n) < 0.0001 ? n : null;
}

function terms(sheet, cellValue) {
  const cell = address => cellValue(sheet.getCell(address));
  const label = address => String(cell(address) ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (label('F73') !== 'total' || label('F69') !== 'tps' || label('F71') !== 'tvq' ||
      label('F75') !== 'nouvtotal' || label('F67') !== 'montant') {
    throw fail('Format de soumission non reconnu. Vérifie le classeur et son total dans Drive.');
  }
  const base = ['G67', 'G69', 'G71', 'G73'].map(a => cents(cell(a)));
  if (base.some(n => n === null) || base[0] <= 0 || base[0] + base[1] + base[2] !== base[3]) {
    throw fail('Le sous-total, la TPS et la TVQ ne correspondent pas au total du classeur.');
  }
  const optional = a => {
    const v = cell(a);
    return v === '' || v == null ? 0 : cents(v);
  };
  const extra = ['I67', 'I69', 'I71', 'I73'].map(optional);
  const total = cents(cell('J75'));
  if (!total || extra.some(n => n === null) || extra[0] + extra[1] + extra[2] !== extra[3] || total !== base[3] + extra[3]) {
    throw fail('Le total final ou les ajouts sont absents ou incohérents. Aucun montant n’a été estimé.');
  }
  const [deposit, remainder] = ['F63', 'F65'].map(a => cents(cell(a)));
  const validDeposit = label('D63').startsWith('montantdudepot') &&
    label('D65').startsWith('montantfinal') && deposit > 0 && remainder > 0 && deposit + remainder === total;
  return { total, subtotal: base[0] + extra[0], tps: base[1] + extra[1], tvq: base[2] + extra[2], deposit: validDeposit ? deposit : null };
}

module.exports = { cents, fail, terms };
