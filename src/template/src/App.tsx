import { StatusBar } from "expo-status-bar";
import { useColorScheme } from "react-native";
import { TamaguiProvider } from "tamagui";
import { tamaguiConfig } from "../tamagui.config";
import { HomeScreen } from "./HomeScreen";

/**
 * The app's root: every screen is drawn in Tamagui's light or dark theme, whichever the phone or browser is set to
 * (`userInterfaceStyle: "automatic"` in app.json lets the phone report it), and redrawn when that setting changes.
 */
export default function App() {
  const theme = useColorScheme() === "dark" ? "dark" : "light";
  return (
    <TamaguiProvider config={tamaguiConfig} defaultTheme={theme}>
      <StatusBar style="auto" />
      <HomeScreen />
    </TamaguiProvider>
  );
}
