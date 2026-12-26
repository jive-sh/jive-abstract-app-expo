import * as Option from 'effect/Option';
import * as Predicate from 'effect/Predicate';
import { Text, View } from 'react-native';

/** Expo puts the variable's value here when it exports the app; an export without one is broken, so the app stops. */
const environment = Option.getOrThrow(Option.liftPredicate(Predicate.isString)(process.env.EXPO_PUBLIC_ENVIRONMENT_LABEL));

/** Shows which environment's build this is, so a test can tell the deployments apart. */
export default function App() {
  return (
    <View>
      <Text testID="environment">{environment}</Text>
    </View>
  );
}
