/**
 * Where a message is allowed to go. The ONE place that decides it, used both to
 * route the send and to label it in the UI, so the two cannot disagree.
 */

export type EffectiveMode = "local" | "hybrid" | "cloud";

interface RoutingPersona {
  preferred_backend?: string;
  enable_local_anonymizer?: boolean;
  anonymization_mode?: string;
  enable_cloud_delegation?: boolean;
}

/** "Local Only" advisors: nothing they are told may leave the device. */
export function isDeviceOnly(persona?: RoutingPersona | null): boolean {
  return persona?.preferred_backend === "ollama";
}

/** The advisor refuses to send unless personal data detection really ran. */
export function requiresDetection(persona?: RoutingPersona | null): boolean {
  return persona?.anonymization_mode === "required";
}

/**
 * The strictest of: the user's mode, the advisor's own setting, and the model.
 * The user can always choose more privacy than the advisor asks for, never less.
 */
export function getEffectiveMode(
  privacyMode: EffectiveMode,
  persona?: RoutingPersona | null,
  model?: { provider?: string } | null
): EffectiveMode {
  if (privacyMode === "local" || isDeviceOnly(persona) || model?.provider === "ollama") {
    return "local";
  }
  if (
    privacyMode === "hybrid" ||
    persona?.preferred_backend === "hybrid" ||
    persona?.enable_local_anonymizer ||
    requiresDetection(persona)
  ) {
    return "hybrid";
  }
  return "cloud";
}

interface ReviewSettings {
  alwaysReviewBeforeSend: boolean;
  skipCloudReview: boolean;
}

/**
 * Hybrid sends are reviewed unless the user trusts the provider. That trust
 * assumes personal data was removed, so it does not cover sends where detection
 * could not run.
 */
export function needsReview(
  mode: EffectiveMode,
  settings: ReviewSettings,
  detectionRan: boolean
): boolean {
  if (settings.alwaysReviewBeforeSend) return true;
  return mode === "hybrid" && (!settings.skipCloudReview || !detectionRan);
}

/**
 * Background requests (titles, project minutes) have no review step, so they may
 * only use the cloud when an ordinary message would be sent without one.
 */
export function allowsBackgroundCloud(mode: EffectiveMode, settings: ReviewSettings): boolean {
  return mode !== "local" && !needsReview(mode, settings, true);
}

/** Letting the local model ask the cloud for help is opt-in, and never for local-only chats. */
export function allowsCloudDelegation(
  privacyMode: EffectiveMode,
  persona: RoutingPersona | null | undefined,
  settings: ReviewSettings
): boolean {
  return (
    persona?.enable_cloud_delegation === true &&
    privacyMode !== "local" &&
    !isDeviceOnly(persona) &&
    !settings.alwaysReviewBeforeSend
  );
}
