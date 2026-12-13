import { httpsCallable } from "firebase/functions";
import { functions } from "./firebase";

export async function callShop(name, input) {
  const response = await httpsCallable(functions, name)(input);
  return response.data;
}
