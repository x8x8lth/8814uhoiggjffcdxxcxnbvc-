import { callShop } from "./shopApi";

export const searchCity = (value) =>
  callShop("deliveryLookup", { type: "cities", value });
export const getWarehouses = (value) =>
  callShop("deliveryLookup", { type: "warehouses", value });
