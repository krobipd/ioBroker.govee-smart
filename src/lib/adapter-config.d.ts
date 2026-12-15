// Augments the global `ioBroker.AdapterConfig` interface so `this.config`
// in the adapter class is automatically typed without `as unknown as ...`
// casts. The shape mirrors `io-package.json:native`.
declare global {
  namespace ioBroker {
    interface AdapterConfig {
      /** Govee Cloud API key (optional — enables scenes, segments, device names) */
      apiKey: string;
      /** Govee account email (optional — enables MQTT real-time status) */
      goveeEmail: string;
      /** Govee account password (optional — enables MQTT real-time status) */
      goveePassword: string;
      /**
       * UDP port the LAN replies arrive on — fixed by the Govee protocol (4002).
       * Declared so the admin's port-conflict check sees this instance; the
       * code binds the constant, the form shows the field disabled.
       */
      port: number;
      /** Listen address for the LAN sockets ("0.0.0.0" = all interfaces); `networkInterface` until 2.36.0 */
      bind: string;
      /**
       * Where the adapter searches for lights (`DiscoveryMode`): `mixed` (the default — the network search and the
       * addresses entered on the device cards), `manual` (only the entered addresses), `search` (only the network
       * search). Any other value, or none, is `mixed`.
       */
      discovery: string;
      /**
       * Fleet deletion option 1 (round 185): a datapoint the adapter no longer provides goes although a user records
       * it. Off: it stays with every object above it, and the log names it (`object-removal.ts`).
       */
      deleteRecordedStates: boolean;
      /** Fleet deletion option 2 (round 185): with option 1 on, every recording instance deletes the data first. */
      deleteRecordedHistory: boolean;
      /**
       * Govee 2FA verification code. Empty unless Govee has demanded 2FA on the
       * account (status 454). User pastes the code from the Govee email here;
       * the adapter never clears the field — a code Govee accepted or refused is
       * remembered as a hash in `verification-code.json` and left out of every
       * later login until the user enters a new one.
       */
      mqttVerificationCode: string;
    }

    /**
     * Custom notification scope for this adapter, declared in io-package.json
     * `notifications`. Augmenting the built-in `NotificationScopes` lets
     * `registerNotification("govee-smart", "userActionRequired", …)` type-check
     * without a cast. The single category surfaces user-actionable problems.
     */
    interface NotificationScopes {
      "govee-smart": "userActionRequired";
    }
  }
}

// This file needs to be a module — see https://www.typescriptlang.org/docs/handbook/declaration-files/templates/global-modifying-module-d-ts.html
export {};
