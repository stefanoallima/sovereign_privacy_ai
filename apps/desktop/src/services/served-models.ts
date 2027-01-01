/**
 * Providers add and retire models all the time, and a retired one fails every
 * chat with a 404. So ask the endpoint what it serves and move off models that
 * are gone. Sends only the API key, to the endpoint the key belongs to.
 */
import { useSettingsStore } from "@/stores/settings";
import { fetchEndpointModels } from "@/services/model-discovery";

export async function refreshServedModels(): Promise<void> {
  const { settings, applyServedModels } = useSettingsStore.getState();
  if (!settings.nebiusApiKey || settings.privacyMode === "local") return;
  try {
    applyServedModels(
      await fetchEndpointModels(settings.nebiusApiEndpoint, settings.nebiusApiKey)
    );
  } catch {
    // Offline, bad key, or no model list: keep the current choice.
  }
}
