import { Alert, Linking } from "react-native";

// Android only lets Back (or a tap outside) close a dialog that says it's cancelable.

/** Asks before doing something that can't be undone. */
export function confirm(title: string, message: string, action: string, onConfirm: () => void) {
  Alert.alert(
    title,
    message,
    [
      { text: "Cancel", style: "cancel" },
      { text: action, style: "destructive", onPress: onConfirm },
    ],
    { cancelable: true },
  );
}

export function notify(title: string, message: string) {
  Alert.alert(title, message, [{ text: "OK" }], { cancelable: true });
}

export function openLink(url: string) {
  Linking.openURL(url).catch(() => notify("Couldn't open the link", url));
}
