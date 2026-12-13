const { createHash } = require("node:crypto");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");
const { setGlobalOptions } = require("firebase-functions/v2");
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const {
  onDocumentCreated,
  onDocumentUpdated,
} = require("firebase-functions/v2/firestore");
const { defineSecret } = require("firebase-functions/params");
const {
  keys,
  str,
  id,
  uuid,
  email,
  invalid,
  unavailable,
  orderInput,
  priceOrder,
} = require("./pricing");

initializeApp();
const db = getFirestore();
setGlobalOptions({ region: "europe-west1", maxInstances: 10 });
const bot = defineSecret("TELEGRAM_BOT_TOKEN");
const chat = defineSecret("TELEGRAM_CHAT_ID");
const np = defineSecret("NOVA_POSHTA_API_KEY");
const demo =
  process.env.FUNCTIONS_EMULATOR === "true" &&
  /^demo-/.test(process.env.GCLOUD_PROJECT || "");
const callable = { enforceAppCheck: !demo };
const hash = (value) => createHash("sha256").update(value).digest("hex");
const timestamp = () => FieldValue.serverTimestamp();
const isMember = (r) =>
  !!r.auth && r.auth.token.firebase?.sign_in_provider !== "anonymous";
function member(r) {
  if (!isMember(r))
    throw new HttpsError("unauthenticated", "Увійдіть у свій акаунт.");
  return r.auth.uid;
}

// A fixed document per caller/operation bounds storage. No request bodies or plaintext IPs are logged.
async function limit(r, operation, maximum, seconds) {
  const actor = r.auth?.uid || r.rawRequest.ip || "unknown";
  const ref = db
    .collection("requestLimits")
    .doc(hash(JSON.stringify([operation, actor])));
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const window = Math.floor(Date.now() / (seconds * 1000));
    const count = snap.get("window") === window ? snap.get("count") : 0;
    if (count >= maximum)
      throw new HttpsError(
        "resource-exhausted",
        "Забагато запитів. Спробуйте пізніше.",
      );
    tx.set(ref, { window, count: count + 1 });
  });
}

exports.ensureProfile = onCall(callable, async (r) => {
  const uid = member(r);
  const ref = db.collection("users").doc(uid);
  await db.runTransaction(async (tx) => {
    const profile = await tx.get(ref);
    if (!profile.exists) {
      tx.create(ref, {
        name: r.auth.token.name || "",
        email: r.auth.token.email || "",
        createdAt: timestamp(),
      });
    } else if (!profile.get("name") && r.auth.token.name) {
      tx.update(ref, { name: r.auth.token.name });
    }
  });
  return {};
});

function receipt(order, orderId) {
  return {
    orderId,
    finalPrice: order.finalPrice,
    discount: order.discount,
    pointsPending: order.pointsPending,
  };
}
exports.createOrder = onCall(callable, async (r) => {
  const data = orderInput(r.data);
  const uid = isMember(r) ? r.auth.uid : null;
  if (data.usePoints && !uid) invalid();
  const orderId = hash(JSON.stringify([uid, data.requestId]));
  const ref = db.collection("orders").doc(orderId);
  const ledger = db.collection("orderLedger").doc(orderId);
  const digest = hash(JSON.stringify(data));
  await limit(r, "order", 20, 600);
  return db.runTransaction(async (tx) => {
    const saved = await tx.get(ledger);
    if (saved.exists) {
      if (saved.get("digest") !== digest)
        throw new HttpsError(
          "already-exists",
          "Дані повторного замовлення змінилися.",
        );
      return saved.get("receipt");
    }
    const productIds = [...new Set(data.items.map((item) => item.id))];
    const products = await tx.getAll(
      ...productIds.map((key) => db.collection("products").doc(key)),
    );
    const wallet = uid && db.collection("wallets").doc(uid);
    const balance = wallet ? ((await tx.get(wallet)).get("balance") ?? 0) : 0;
    const pricing = priceOrder(
      data.items,
      new Map(products.map((p) => [p.id, p.data()])),
      balance,
      data.usePoints,
      !!uid,
    );
    if (Math.round(pricing.finalPrice * 100) !== data.expectedCents)
      unavailable(
        "Ціна або баланс змінилися. Оновіть кошик та перевірте суму.",
      );
    const order = {
      ...pricing,
      userId: uid,
      customer: data.customer,
      shipping: data.shipping,
      payment: data.payment,
      comment: data.comment,
      status: "new",
      createdAt: timestamp(),
    };
    const summary = receipt(order, orderId);
    tx.create(ref, order);
    tx.create(ledger, {
      digest,
      receipt: summary,
      uid,
      spent: pricing.discount,
      earned: pricing.pointsPending,
      settled: true,
      settledStatus: "credited_on_order",
      settledAt: timestamp(),
    });

    if (wallet && (pricing.discount || pricing.pointsPending)) {
      tx.set(
        wallet,
        {
          balance:
            balance - pricing.discount + pricing.pointsPending,
        },
        { merge: true },
      );
    }
    return summary;
  });
});

// Only a trusted operator can change order status. Legacy orders have no server ledger.
exports.settlePoints = onDocumentUpdated(
  { document: "orders/{orderId}", retry: true },
  async (event) => {
    const before = event.data.before.get("status"),
      after = event.data.after.get("status");
    if (before === after || !["paid", "fulfilled", "cancelled"].includes(after))
      return;
    const ref = db.collection("orderLedger").doc(event.params.orderId);
    await db.runTransaction(async (tx) => {
      const ledger = await tx.get(ref);
      if (!ledger.exists || ledger.get("settled")) return;
      const status = (await tx.get(event.data.after.ref)).get("status");
      if (!["paid", "fulfilled", "cancelled"].includes(status)) return;
      const amount =
        status === "cancelled" ? ledger.get("spent") : ledger.get("earned");
      if (amount && ledger.get("uid"))
        tx.set(
          db.collection("wallets").doc(ledger.get("uid")),
          { balance: FieldValue.increment(amount) },
          { merge: true },
        );
      tx.update(ref, {
        settled: true,
        settledStatus: status,
        settledAt: timestamp(),
      });
    });
  },
);

exports.publishReview = onCall(callable, async (r) => {
  const uid = member(r),
    data = r.data;
  const name =
    (r.auth.token.name || "Користувач").trim().slice(0, 100) || "Користувач";
  if (!data || typeof data.text !== "string") invalid();
  const reviewText = str(data.text.replace(/[\r\n\t]/g, " "), 2000);
  const common = { userId: uid, text: reviewText, createdAt: timestamp() };
  const rating = (n) => {
    if (!Number.isInteger(n) || n < 1 || n > 5) invalid();
    return n;
  };
  await limit(r, "review", 5, 600);
  if (data.type === "product") {
    keys(data, ["type", "productId", "text", "rating"]);
    const productId = id(data.productId);
    if (!(await db.collection("products").doc(productId).get()).exists)
      invalid();
    await db
      .collection("reviews")
      .add({
        ...common,
        productId,
        rating: rating(data.rating),
        userName: name,
        userPhoto:
          typeof r.auth.token.picture === "string" &&
          r.auth.token.picture.startsWith("https://")
            ? r.auth.token.picture
            : null,
      });
  } else {
    const fields = [
      "ratingSite",
      "ratingDelivery",
      "ratingStore",
      "ratingConsultation",
    ];
    keys(data, ["type", "text", ...fields]);
    if (data.type !== "store") invalid();
    await db
      .collection("store_reviews")
      .add({
        ...common,
        authorName: name,
        ...Object.fromEntries(fields.map((key) => [key, rating(data[key])])),
      });
  }
  return {};
});

exports.deliveryLookup = onCall({ ...callable, secrets: [np] }, async (r) => {
  keys(r.data, ["type", "value"]);
  const { type, value } = r.data;
  const cities = type === "cities";
  if (!cities && type !== "warehouses") invalid();
  const methodProperties = cities
    ? { CityName: str(value, 100), Limit: "50", Page: "1" }
    : { CityRef: uuid(value), Limit: "500", Language: "UA" };
  if (cities && methodProperties.CityName.length < 3) invalid();
  await limit(r, "delivery", 120, 60);
  if (demo)
    return cities
      ? [
          {
            label: "Тестове місто",
            value: "00000000-0000-0000-0000-000000000001",
          },
        ]
      : [{ label: "Тестове відділення", value: "Тестове відділення" }];
  try {
    const response = await fetch("https://api.novaposhta.ua/v2.0/json/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(10000),
      body: JSON.stringify({
        apiKey: np.value(),
        modelName: "Address",
        calledMethod: cities ? "searchSettlements" : "getWarehouses",
        methodProperties,
      }),
    });
    if (!response.ok) throw new Error();
    const result = await response.json();
    if (!result.success) throw new Error();
    return cities
      ? (result.data[0]?.Addresses || []).map((a) => ({
          label: a.Present,
          value: a.DeliveryCity,
        }))
      : result.data.map((w) => ({
          label: w.Description,
          value: w.Description,
        }));
  } catch {
    throw new HttpsError("unavailable", "Нова пошта тимчасово недоступна.");
  }
});

exports.subscribe = onCall(callable, async (r) => {
  keys(r.data, ["email"]);
  const address = email(r.data.email).toLowerCase();
  await limit(r, "subscription", 6, 600);
  const ref = db.collection("subscriptions").doc(hash(address));
  await db.runTransaction(async (tx) => {
    if (!(await tx.get(ref)).exists)
      tx.create(ref, { email: address, createdAt: timestamp() });
  });
  return {};
});

async function sendTelegram(text, keyboard) {
  if (demo) return;
  const response = await fetch(
    `https://api.telegram.org/bot${bot.value()}/sendMessage`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(12000),
      body: JSON.stringify({
        chat_id: chat.value(),
        text,
        reply_markup: keyboard,
      }),
    },
  ).catch(() => null);
  if (!response?.ok || !(await response.json()).ok)
    throw new Error("Telegram delivery failed");
}
const notify = (document) => ({ document, secrets: [bot, chat], retry: true });
exports.notifyOrder = onDocumentCreated(
  notify("orderLedger/{id}"),
  async (event) => {
    const ref = event.data.ref;
    if ((await ref.get()).get("notifiedAt")) return;
    const o = (await db.collection("orders").doc(event.params.id).get()).data();
    if (!o) return;
    const lines = o.items.map(
      (i) =>
        `${i.quantity} × ${i.name} — ${i.price} грн${i.options.length ? " + " + i.options.map((a) => a.name).join(", ") : ""}`,
    );
    const text = [
      `Нове замовлення ${event.params.id}`,
      `${o.customer.lastName} ${o.customer.firstName} ${o.customer.middleName}`,
      o.customer.phone,
      o.customer.telegram,
      o.customer.email,
      `${o.shipping.city}, ${o.shipping.department}`,
      `Оплата: ${o.payment === "cod" ? "накладений платіж" : "картка"}. Сума: ${o.totalPrice}. Бали списано: ${o.discount}. До сплати: ${o.finalPrice} грн.`,
      `Бали після оплати: ${o.pointsPending}. Коментар: ${o.comment || "—"}`,
      ...lines,
    ].join("\n");
    await sendTelegram(
      text.length > 4000
        ? text.slice(0, 3900) +
            "\nПовний перелік у Firestore за номером замовлення."
        : text,
      {
        inline_keyboard: [
          [
            { text: "✅ Підтвердити", callback_data: "ORDER_CONFIRM" },
            { text: "❌ Скасувати", callback_data: "ORDER_CANCEL" },
          ],
        ],
      },
    );
    await ref.update({ notifiedAt: timestamp() });
  },
);
exports.notifySubscriber = onDocumentCreated(
  notify("subscriptions/{id}"),
  async (event) => {
    if ((await event.data.ref.get()).get("notifiedAt")) return;
    await sendTelegram("Новий підписник: " + event.data.get("email"));
    await event.data.ref.update({ notifiedAt: timestamp() });
  },
);