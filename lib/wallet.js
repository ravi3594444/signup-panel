import { db, saveDB, trimTransactions } from './store.js';
import { newId } from './password.js';

/**
 * Adjust a user's wallet and record a ledger entry.
 * @param {string} userId
 * @param {number} deltaPaise signed amount (positive = credit, negative = debit)
 * @param {string} type deposit | admin_credit | admin_debit | order_charge | order_refund | gift | signup_bonus | referral_bonus
 * @param {string} note human readable description
 * @param {object} extra { order_id, reference, deposit_id, ... }
 */
export function adjustBalance(userId, deltaPaise, type, note, extra = {}) {
  const delta = Math.round(Number(deltaPaise) || 0);
  const user = db.users.find((u) => u.id === userId);
  if (!user) throw new Error('User not found');
  if (delta === 0 && !extra.force) return null;
  user.balance_paise = (user.balance_paise || 0) + delta;
  if (user.balance_paise < 0) user.balance_paise = 0;
  const tx = {
    id: newId(),
    user_id: userId,
    username: user.username,
    type,
    amount_paise: delta,
    balance_after_paise: user.balance_paise,
    note: String(note || '').slice(0, 200),
    created_at: new Date().toISOString(),
    ...extra,
  };
  db.transactions.unshift(tx);
  trimTransactions();
  saveDB();
  return tx;
}

export function publicTx(tx) {
  return {
    id: tx.id,
    type: tx.type,
    amount_paise: tx.amount_paise,
    balance_after_paise: tx.balance_after_paise,
    note: tx.note,
    reference: tx.reference || '',
    order_id: tx.order_id || '',
    created_at: tx.created_at,
  };
}
