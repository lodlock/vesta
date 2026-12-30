import { Alert } from "react-native";
import { t } from "../strings";

export interface SaveOrRevertOptions<T> {
  previous: T;
  next: T;
  apply: (value: T) => void;
  persist: (value: T) => Promise<unknown>;
  onSuccess?: () => void;
  onError?: (err: unknown) => void;
  title?: string;
  message?: string;
}

/**
 * Optimistically apply a setting change, persist it, and revert to `previous`
 * with user-visible feedback if persisting fails.
 */
export async function saveOrRevert<T>({
  previous,
  next,
  apply,
  persist,
  onSuccess,
  onError,
  title,
  message,
}: SaveOrRevertOptions<T>): Promise<boolean> {
  apply(next);
  try {
    await persist(next);
    onSuccess?.();
    return true;
  } catch (err) {
    apply(previous);
    if (onError) {
      onError(err);
    } else {
      const reason = err instanceof Error ? err.message : String(err);
      Alert.alert(
        title ?? t("settings.saveFailed.title"),
        message ?? t("settings.saveFailed.body", { reason }),
      );
    }
    return false;
  }
}
