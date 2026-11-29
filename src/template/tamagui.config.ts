import { defaultConfig } from "@tamagui/config/v6";
import { createTamagui } from "tamagui";

/** Tamagui's default configuration (https://tamagui.dev/docs/core/config-v6): its tokens, fonts, media queries and light and dark themes. */
export const tamaguiConfig = createTamagui(defaultConfig);

export default tamaguiConfig;

type AppTamaguiConfig = typeof tamaguiConfig;

declare module "tamagui" {
  interface TamaguiCustomConfig extends AppTamaguiConfig {}
}
