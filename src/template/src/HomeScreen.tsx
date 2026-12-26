import { useState } from "react";
import { Button, H1, Paragraph, Separator, XStack, YStack } from "tamagui";

/** A sample screen built from Tamagui components, in the theme's own colours: replace it with the app's first screen. */
export function HomeScreen() {
  const [taps, setTaps] = useState(0);
  return (
    <YStack flex={1} items="center" justify="center" gap="4" p="6" bg="background">
      <H1>example-app-expo</H1>
      <Paragraph text="center">An Expo app built with Tamagui and deployed by Jive.</Paragraph>
      <Separator self="stretch" />
      <XStack items="center" gap="3">
        <Button variant="outlined" onPress={() => setTaps(taps + 1)}>
          Tap me
        </Button>
        <Paragraph aria-label="Taps">{taps === 1 ? "1 tap" : `${taps} taps`}</Paragraph>
      </XStack>
    </YStack>
  );
}
