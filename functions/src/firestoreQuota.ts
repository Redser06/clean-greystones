import { FieldValue, getFirestore, type Firestore } from 'firebase-admin/firestore';
import {
  TRIAGE_QUOTA_COLLECTION,
  type QuotaDatabase,
  type QuotaWrite,
} from './triageQuota.js';

/**
 * Admin SDK access to the Clean Greystones quota collection.
 * Clients cannot read or write these documents; see firestore.rules.
 */
export function firestoreQuotaDatabase(db: Firestore = getFirestore()): QuotaDatabase {
  return {
    async runTransaction(update) {
      return db.runTransaction(async (tx) => {
        const writes: Array<{ id: string; data: QuotaWrite }> = [];
        const result = await update({
          async get(docId) {
            const snap = await tx.get(db.collection(TRIAGE_QUOTA_COLLECTION).doc(docId));
            if (!snap.exists) return null;
            const count = snap.get('count');
            if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) {
              throw new Error('Quota counter is corrupt.');
            }
            return { count };
          },
          set(docId, data) {
            writes.push({ id: docId, data });
          },
        });
        for (const write of writes) {
          tx.set(
            db.collection(TRIAGE_QUOTA_COLLECTION).doc(write.id),
            { ...write.data, updatedAt: FieldValue.serverTimestamp() },
            { merge: true }
          );
        }
        return result;
      });
    },
  };
}
