// One-time credit per Firebase UID from a reviewed list of opening balances.
const fs = require("node:fs");
const { createRequire } = require("node:module");
const server = createRequire(require.resolve("../functions/package.json"));
const { initializeApp, deleteApp } = server("firebase-admin/app");
const { getFirestore, FieldValue } = server("firebase-admin/firestore");

async function applyOpeningBalance(db, uid, amount) {
  const wallet = db.collection("wallets").doc(uid);
  const marker = db.collection("openingBalances").doc(uid);
  return db.runTransaction(async (tx) => {
    const prev = await tx.get(marker);
    if (prev.exists) {
      if (prev.get("amount") !== amount)
        throw new Error("Сумма по этому UID уже импортирована и отличается.");
      return false;
    }
    const balance = (await tx.get(wallet)).get("balance") ?? 0;
    if (
      !Number.isSafeInteger(balance) ||
      balance < 0 ||
      !Number.isSafeInteger(balance + amount)
    )
      throw new Error("Проверьте кошелёк.");
    tx.set(wallet, { balance: balance + amount }, { merge: true });
    tx.create(marker, { amount, createdAt: FieldValue.serverTimestamp() });
    return true;
  });
}

async function main() {
  const [projectId, file, flag] = process.argv.slice(2);
  if (!projectId || !file || (flag && flag !== "--apply"))
    throw new Error(
      "node scripts/import-balances.cjs PROJECT reviewed.json [--apply]",
    );
  const rows = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!Array.isArray(rows)) throw new Error("Ожидается массив записей.");
  const uids = new Set();
  for (const row of rows) {
    if (
      !row ||
      typeof row.uid !== "string" ||
      !row.uid ||
      row.uid.length > 128 ||
      row.uid.includes("/") ||
      uids.has(row.uid) ||
      !Number.isSafeInteger(row.balance) ||
      row.balance < 0
    )
      throw new Error("Проверьте UID, повторы и целые неотрицательные суммы.");
    uids.add(row.uid);
  }
  if (!flag) {
    console.log(
      `Проверено строк: ${rows.length}. Для записи добавьте --apply.`,
    );
    return;
  }
  const app = initializeApp({ projectId });
  try {
    const db = getFirestore(app);
    let count = 0;
    for (const row of rows)
      if (await applyOpeningBalance(db, row.uid, row.balance)) count++;
    console.log(
      `Зачислений: ${count}. Уже обработано: ${rows.length - count}.`,
    );
  } finally {
    await deleteApp(app);
  }
}
if (require.main === module)
  main().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
module.exports = { applyOpeningBalance };
