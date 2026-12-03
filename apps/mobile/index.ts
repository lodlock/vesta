import "react-native-get-random-values";
import "expo-router/entry";
import { AppRegistry } from "react-native";

// The lock-screen assistant's turn, run with no Activity of ours mounted (see
// lib/lockscreen/headless.ts and LodnarbLockAssist.kt). Required lazily so an ordinary
// launch pays nothing for it.
AppRegistry.registerHeadlessTask("LodnarbLockedAssist", () => (data) =>
  require("./lib/lockscreen/headless").lockedAssistTask(data));
