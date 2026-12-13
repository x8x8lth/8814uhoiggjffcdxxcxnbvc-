import React, { createContext, useContext, useEffect, useState } from "react";
import { 
  onAuthStateChanged, 
  signInWithPopup, 
  signOut, 
  createUserWithEmailAndPassword, 
  signInWithEmailAndPassword,
  updateProfile 
} from "firebase/auth";
import { doc, onSnapshot } from "firebase/firestore"; 
import { auth, googleProvider, db } from "../firebase";

import { callShop } from "../shopApi";

const AuthContext = createContext();

export function useAuth() {
  return useContext(AuthContext);
}

export function AuthProvider({ children }) {
  const [currentUser, setCurrentUser] = useState(null);
  const [userData, setUserData] = useState(null);
  const [loading, setLoading] = useState(true);

  function loginWithGoogle() {
    return signInWithPopup(auth, googleProvider);
  }

  async function registerWithEmail(email, password, name) {
    const result = await createUserWithEmailAndPassword(auth, email, password);
    await updateProfile(result.user, { displayName: name });
    
    await result.user.getIdToken(true);
    await callShop("ensureProfile", {}).catch(() => console.warn("Профіль тимчасово недоступний."));
  }

  function loginWithEmail(email, password) {
    return signInWithEmailAndPassword(auth, email, password);
  }

  function logout() {
    return signOut(auth);
  }

  useEffect(() => {
    let stopWallet;
    const unsubscribe = onAuthStateChanged(auth, (user) => {
      stopWallet?.();
      setCurrentUser(user);
      setUserData(null);
      setLoading(false);
      if (user) {
        callShop("ensureProfile", {}).catch(() => console.warn("Профіль тимчасово недоступний."));
        stopWallet = onSnapshot(doc(db, "wallets", user.uid), snapshot => {
          if (auth.currentUser?.uid === user.uid) setUserData(snapshot.data() || {balance: 0});
        }, () => setUserData(null));
      }
    });
    return () => { stopWallet?.(); unsubscribe(); };
  }, []);

  const value = {
    currentUser,
    userData,
    loginWithGoogle,
    registerWithEmail,
    loginWithEmail,
    logout
  };

  return (
    <AuthContext.Provider value={value}>
      {!loading && children}
    </AuthContext.Provider>
  );
}