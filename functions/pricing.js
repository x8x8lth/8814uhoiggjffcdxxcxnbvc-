const { HttpsError } = require("firebase-functions/v2/https");
const addons = require("./addons.json");
const invalid = (message = "Перевірте введені дані.") => {
  throw new HttpsError("invalid-argument", message);
};
const unavailable = (message) => {
  throw new HttpsError("failed-precondition", message);
};

function keys(value, fields) {
  if (
    !value ||
    Object.getPrototypeOf(value) !== Object.prototype ||
    Object.keys(value).some((key) => !fields.includes(key))
  )
    invalid();
}
function str(value, max, required = true) {
  if (
    typeof value !== "string" ||
    value.length > max ||
    (required && !value.trim()) ||
    /\p{Cc}/u.test(value)
  )
    invalid();
  return value.trim();
}
function id(value) {
  const result = str(value, 512);
  if (
    result.includes("/") ||
    result === "." ||
    result === ".." ||
    /^__.*__$/.test(result)
  )
    invalid();
  return result;
}
function uuid(value) {
  if (
    typeof value !== "string" ||
    !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value)
  )
    invalid();
  return value;
}
function email(value) {
  const result = str(value, 254);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(result)) invalid("Перевірте email.");
  return result;
}
function orderInput(input) {
  keys(input, ["requestId", "items", "form", "usePoints", "expectedCents"]);
  const requestId = uuid(input.requestId);
  if (
    !Array.isArray(input.items) ||
    !input.items.length ||
    input.items.length > 40 ||
    typeof input.usePoints !== "boolean" ||
    !Number.isSafeInteger(input.expectedCents) ||
    input.expectedCents < 0
  )
    invalid();
  const items = input.items.map((line) => {
    keys(line, ["id", "quantity", "options"]);
    if (
      !Number.isInteger(line.quantity) ||
      line.quantity < 1 ||
      line.quantity > 999 ||
      !Array.isArray(line.options) ||
      line.options.length > addons.length ||
      line.options.some((opt) => !addons.some((a) => a.id === opt)) ||
      new Set(line.options).size !== line.options.length
    )
      invalid();
    return {
      id: id(line.id),
      quantity: line.quantity,
      options: [...line.options].sort(),
    };
  });
  const f = input.form;
  keys(f, [
    "firstName",
    "lastName",
    "middleName",
    "phone",
    "telegram",
    "email",
    "payment",
    "cityRef",
    "cityName",
    "department",
    "comment",
  ]);
  const phone = str(f.phone, 32);
  if (
    !/^\+?[\d ()-]+$/.test(phone) ||
    !/^\d{9,15}$/.test(phone.replace(/\D/g, ""))
  )
    invalid("Перевірте номер телефону.");
  if (!["cod", "card"].includes(f.payment)) invalid();
  if (typeof f.comment !== "string") invalid();
  const customer = {
    firstName: str(f.firstName, 80),
    lastName: str(f.lastName, 80),
    middleName: str(f.middleName, 80, false),
    phone,
    telegram: str(f.telegram, 80),
    email: f.email === "" ? "" : email(f.email),
  };
  const shipping = {
    cityRef: uuid(f.cityRef),
    city: str(f.cityName, 250),
    department: str(f.department, 320),
  };
  return {
    requestId,
    items,
    customer,
    shipping,
    payment: f.payment,
    comment: str(f.comment.replace(/[\r\n\t]/g, " "), 600, false),
    usePoints: input.usePoints,
    expectedCents: input.expectedCents,
  };
}
function catalogNumber(value, decimal = false) {
  const pattern = decimal ? /^\d+(\.\d{1,2})?$/ : /^\d+$/;
  if (
    !["number", "string"].includes(typeof value) ||
    !pattern.test(String(value).trim()) ||
    Number(value) > 100000000
  )
    unavailable("Перевірте дані товару в каталозі.");
  return Number(value);
}
function priceOrder(lines, catalog, balance, usePoints, member) {
  if (!Number.isSafeInteger(balance) || balance < 0)
    unavailable("Потрібна перевірка балансу.");
  if (usePoints && !member) invalid();
  let cents = 0,
    earned = 0;
  const quantities = new Map();
  const items = lines.map((line) => {
    const p = catalog.get(line.id);
    if (!p || p.inStock === false) unavailable("Товар закінчився.");
    const count = (quantities.get(line.id) || 0) + line.quantity;
    quantities.set(line.id, count);
    const stock =
      p.quantity == null || p.quantity === "" ? 100 : catalogNumber(p.quantity);
    if (count > stock) unavailable("Недостатньо товару на складі.");
    const options = addons.filter((opt) => line.options.includes(opt.id));
    if (options.length && String(p.category).trim().toLowerCase() !== "liquids")
      invalid();
    const base = Math.round(catalogNumber(p.price, true) * 100);
    if (!base) unavailable("Ціну товару не задано.");
    const unit = base + options.reduce((sum, opt) => sum + opt.price * 100, 0);
    cents += unit * line.quantity;
    earned += catalogNumber(p.points || 0) * line.quantity;
    const suffix = p.flavor || p.color;
    return {
      id: line.id,
      name: suffix ? `${p.name} (${suffix})` : p.name,
      price: unit / 100,
      quantity: line.quantity,
      options: options.map(({ id, name, price }) => ({ id, name, price })),
    };
  });
  const discount = usePoints ? Math.min(balance, Math.floor(cents / 100)) : 0;
  return {
    items,
    totalPrice: cents / 100,
    discount,
    finalPrice: (cents - discount * 100) / 100,
    pointsPending: member && !usePoints ? earned : 0,
  };
}
module.exports = {
  keys,
  str,
  id,
  uuid,
  email,
  invalid,
  unavailable,
  orderInput,
  priceOrder,
};
