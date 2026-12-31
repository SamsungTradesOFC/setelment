const admin = require("firebase-admin");

const DATABASE_URL =
  process.env.FIREBASE_DB_URL ||
  "https://samsungtrades-16334-default-rtdb.firebaseio.com";

const CHECK_INTERVAL_MS = Number(process.env.CHECK_INTERVAL_MS || 60 * 1000); // 1 min
const DAY_MS = 24 * 60 * 60 * 1000;

function initFirebase() {
  if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
      databaseURL: DATABASE_URL,
    });
  } else {
    const serviceAccount = require("./serviceAccountKey.json");
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
      databaseURL: DATABASE_URL,
    });
  }
  return admin.database();
}

const db = initFirebase();

function roundMoney(val) {
  return Number(Number(val || 0).toFixed(2));
}

async function settleInvestmentForUser(uid, invId, inv, nowMs) {
  if (!inv || inv.status === "expired" || inv.status === "completed") {
    return;
  }

  const startMs = inv.purchasedAt ? new Date(inv.purchasedAt).getTime() : NaN;
  if (!Number.isFinite(startMs)) return;

  const totalDays = Math.max(1, Number(inv.days || 1));
  const dailyEarning = roundMoney(inv.dailyEarning || 0);
  if (dailyEarning <= 0) return;

  const elapsedMs = nowMs - startMs;
  if (elapsedMs < DAY_MS) return; // Abhi 24h poore nahi hue

  const eligibleDays = Math.min(totalDays, Math.floor(elapsedMs / DAY_MS));
  const alreadySettled = Number(inv.settledDays || 0);

  if (eligibleDays <= alreadySettled) {
    if (alreadySettled >= totalDays && inv.status !== "expired") {
      await db.ref(`users/${uid}/investments/${invId}/status`).set("expired");
    }
    return;
  }

  const daysToCredit = eligibleDays - alreadySettled;
  const creditAmount = roundMoney(daysToCredit * dailyEarning);

  // Per-day lock taaki double settlement na ho
  const invRef = db.ref(`users/${uid}/investments/${invId}`);
  let claimedDays = 0;

  for (let dayNum = alreadySettled + 1; dayNum <= eligibleDays; dayNum++) {
    const dayLockRef = invRef.child(`settlements/day_${dayNum}`);
    const txRes = await dayLockRef.transaction((current) => {
      if (current !== null) return; // Already settled
      return {
        day: dayNum,
        amount: dailyEarning,
        settledAt: new Date(nowMs).toISOString(),
      };
    });
    if (txRes.committed) {
      claimedDays += 1;
    }
  }

  if (claimedDays <= 0) return;

  const finalCredit = roundMoney(claimedDays * dailyEarning);
  const balanceRef = db.ref(`users/${uid}/balance`);

  await balanceRef.transaction((bal) => {
    const currentBal = roundMoney(bal || 0);
    return roundMoney(currentBal + finalCredit);
  });

  const newSettledTotal = alreadySettled + claimedDays;
  const updates = {
    settledDays: newSettledTotal,
    totalEarnedSoFar: roundMoney(Number(inv.totalEarnedSoFar || 0) + finalCredit),
    lastSettledAt: new Date(nowMs).toISOString(),
  };

  if (newSettledTotal >= totalDays) {
    updates.status = "expired";
  }

  await invRef.update(updates);

  console.log(
    `[SETTLED] uid=${uid} inv=${invId} +₹${finalCredit} (${claimedDays}d) -> settled ${newSettledTotal}/${totalDays}`
  );
}

async function runSettlementCycle() {
  const nowMs = Date.now();
  try {
    const usersSnap = await db.ref("users").once("value");
    if (!usersSnap.exists()) return;

    const users = usersSnap.val() || {};
    const tasks = [];

    for (const [uid, userData] of Object.entries(users)) {
      const investments = userData && userData.investments;
      if (!investments || typeof investments !== "object") continue;

      for (const [invId, inv] of Object.entries(investments)) {
        tasks.push(settleInvestmentForUser(uid, invId, inv, nowMs));
      }
    }

    await Promise.allSettled(tasks);
  } catch (err) {
    console.error("[CYCLE ERROR]", err.message || err);
  }
}

console.log(
  `Investment auto-settlement worker started. Interval: ${CHECK_INTERVAL_MS}ms`
);
runSettlementCycle();
setInterval(runSettlementCycle, CHECK_INTERVAL_MS);
