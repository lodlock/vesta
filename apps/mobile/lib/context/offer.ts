import { Alert } from "react-native";
import { t } from "../strings";
import { enlarge, nextEnlargement } from "./enlarge";

/** Asks before it loads the model again. */
export async function offerLargerContext(): Promise<void> {
  const failed = (err: unknown) => Alert.alert(t("chat.largerContext"), err instanceof Error ? err.message : String(err));
  try {
    const next = await nextEnlargement();
    if (!next) return Alert.alert(t("chat.largerContext"), t("chat.larger.none"));
    Alert.alert(
      t("chat.larger.title", { tokens: next.tokens.toLocaleString("en-US") }),
      next.extraBytes === null ? t("chat.larger.bodyUnknown")
        : t("chat.larger.body", { mb: Math.round(next.extraBytes / 1e6).toLocaleString("en-US") }),
      [
        { text: t("sampling.cancel"), style: "cancel" },
        { text: t("chat.larger.confirm"), onPress: () => void enlarge(next).catch(failed) },
      ],
    );
  } catch (err) {
    failed(err);
  }
}
