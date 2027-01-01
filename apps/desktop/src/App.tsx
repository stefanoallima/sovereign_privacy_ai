import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { useSettingsStore, useChatStore, useCanvasStore } from "@/stores";
import { Sidebar } from "@/components/chat/Sidebar";
import { ChatWindow } from "@/components/chat/ChatWindow";
import { ContextPanel } from "@/components/contexts/ContextPanel";
import { Drawer } from "@/components/layout/Drawer";
import { BottomSheet } from "@/components/layout/BottomSheet";
import { MobileHeader } from "@/components/layout/MobileHeader";
import { WorkspaceLayout } from "@/components/layout/WorkspaceLayout";
import { useGlobalShortcut } from "@/hooks/useGlobalShortcut";
import { refreshServedModels } from "@/services/served-models";
import { useIsMobile } from "@/hooks/useMediaQuery";
import { useProfileStore } from "@/stores/profiles";
import { useWizardStore } from "@/stores/wizard";
import { UpdateNotification } from "@/components/updater/UpdateNotification";
import { LegalDisclaimer } from "@/components/legal/LegalDisclaimer";
import { useAppTour } from "@/hooks/useAppTour";
import { BRAND } from "@/config/branding";
import { BRAND_DEFAULTS } from "@/config/defaults";
import { perfMeasure } from "@/utils/perf";
import "@/styles/tour.css";

const SettingsDialog = lazy(() =>
  import("@/components/settings/SettingsDialog").then((m) => ({
    default: m.SettingsDialog,
  }))
);
const SetupWizard = lazy(() =>
  import("@/components/wizard/SetupWizard").then((m) => ({
    default: m.SetupWizard,
  }))
);
const SupportChat = lazy(() =>
  import("@/components/support/SupportChat").then((m) => ({
    default: m.SupportChat,
  }))
);
const DocumentUploadWidget = lazy(() =>
  import("@/components/pii/DocumentUploadWidget").then((m) => ({
    default: m.DocumentUploadWidget,
  }))
);

function LoadingScreen() {
  return (
    <div className="flex h-screen w-screen items-center justify-center bg-[hsl(var(--background))]">
      <div className="flex flex-col items-center gap-4">
        <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
        <p className="text-sm text-muted-foreground">Loading...</p>
      </div>
    </div>
  );
}

function MainApp() {
  const theme = useSettingsStore((s) => s.settings.theme);
  const nebiusApiKey = useSettingsStore((s) => s.settings.nebiusApiKey);
  const airplaneMode = useSettingsStore((s) => s.settings.airplaneMode);
  const chatInitialized = useChatStore((s) => s.isInitialized);
  const initChat = useChatStore((s) => s.initialize);
  const currentConversationId = useChatStore((s) => s.currentConversationId);
  const initCanvas = useCanvasStore((s) => s.initialize);
  const canvasInitialized = useCanvasStore((s) => s.isInitialized);
  const isUploadModalOpen = useProfileStore((s) => s.isUploadModalOpen);
  const setUploadModalOpen = useProfileStore((s) => s.setUploadModalOpen);
  const people = useProfileStore((s) => s.people);
  const wizardCompleted = useWizardStore((s) => s.wizardCompleted);
  const showWizard = useWizardStore((s) => s.showWizard);
  const completeWizard = useWizardStore((s) => s.completeWizard);
  const { startTour, tourCompleted } = useAppTour();
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);
  const [isContextPanelOpen, setIsContextPanelOpen] = useState(false);
  const [isSupportOpen, setIsSupportOpen] = useState(false);
  const measuredInteractiveRef = useRef(false);

  const isMobile = useIsMobile();

  // Set up global shortcut listener for voice (Ctrl+Space)
  useGlobalShortcut();

  // Initialize chat store if not already
  useEffect(() => {
    if (!chatInitialized) {
      initChat();
    } else if (!measuredInteractiveRef.current) {
      measuredInteractiveRef.current = true;
      perfMeasure("app:interactive", "app:boot");
    }
  }, [chatInitialized, initChat]);

  // Initialize canvas store if not already
  useEffect(() => {
    if (!canvasInitialized) initCanvas();
  }, [canvasInitialized, initCanvas]);

  // Apply theme on mount and when it changes
  useEffect(() => {
    const root = document.documentElement;

    if (theme === "system") {
      const prefersDark = window.matchMedia(
        "(prefers-color-scheme: dark)"
      ).matches;
      root.classList.toggle("dark", prefersDark);
    } else {
      root.classList.toggle("dark", theme === "dark");
    }
  }, [theme]);

  // Listen for system theme changes
  useEffect(() => {
    if (theme !== "system") return;

    const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
    const handler = (e: MediaQueryListEvent) => {
      document.documentElement.classList.toggle("dark", e.matches);
    };

    mediaQuery.addEventListener("change", handler);
    return () => mediaQuery.removeEventListener("change", handler);
  }, [theme]);

  // Trigger app tour after wizard completion (first time only)
  useEffect(() => {
    if (wizardCompleted && !showWizard && !tourCompleted && chatInitialized) {
      const timer = setTimeout(() => startTour(), 500);
      return () => clearTimeout(timer);
    }
  }, [wizardCompleted, showWizard, tourCompleted, chatInitialized, startTour]);

  // Open settings automatically if no API key is set (only if wizard already completed)
  useEffect(() => {
    if (!nebiusApiKey && chatInitialized && wizardCompleted && !airplaneMode) {
      setIsSettingsOpen(true);
    }
  }, [nebiusApiKey, chatInitialized, wizardCompleted, airplaneMode]);

  // Normattiva build: skip the wizard entirely. The Normattiva config is
  // pre-populated by BRAND_DEFAULTS (default persona, default model, default
  // backend) so there's nothing for the user to choose in the wizard.
  useEffect(() => {
    if (
      BRAND_DEFAULTS[BRAND].hideWizard &&
      chatInitialized &&
      !wizardCompleted
    ) {
      completeWizard();
    }
  }, [chatInitialized, wizardCompleted, completeWizard]);

  // Move off models the cloud provider has retired (see served-models.ts).
  useEffect(() => {
    if (chatInitialized && wizardCompleted) void refreshServedModels();
  }, [chatInitialized, wizardCompleted]);

  // Show loading while chat store initializes
  if (!chatInitialized) {
    return <LoadingScreen />;
  }

  // Show setup wizard on first launch or when explicitly opened.
  // The Normattiva build has BRAND_DEFAULTS.normattiva.hideWizard = true; the
  // wizard is skipped entirely (its defaults are pre-populated). We still
  // gate here so any future code that calls resetWizard() on a Normattiva
  // build cannot reach the SetupWizard component.
  if ((!wizardCompleted || showWizard) && !BRAND_DEFAULTS[BRAND].hideWizard) {
    return (
      <Suspense fallback={<LoadingScreen />}>
        <SetupWizard />
      </Suspense>
    );
  }

  // Mobile Layout
  if (isMobile) {
    return (
      <div className="flex flex-col h-screen w-screen overflow-hidden bg-[hsl(var(--background))]">
        {/* Mobile Header */}
        <MobileHeader
          onMenuClick={() => setIsSidebarOpen(true)}
          onSettingsClick={() => setIsSettingsOpen(true)}
          onContextClick={() => setIsContextPanelOpen(true)}
        />

        {/* Main Chat Area */}
        <main className="flex-1 overflow-hidden relative">
          <ChatWindow />
        </main>

        {/* Sidebar Drawer */}
        <Drawer
          isOpen={isSidebarOpen}
          onClose={() => setIsSidebarOpen(false)}
          title="Conversations"
        >
          <Sidebar
            onSettingsClick={() => {
              setIsSidebarOpen(false);
              setIsSettingsOpen(true);
            }}
            onSupportClick={() => {
              setIsSidebarOpen(false);
              setIsSupportOpen(true);
            }}
          />
        </Drawer>

        {/* Context Panel Bottom Sheet */}
        <BottomSheet
          isOpen={isContextPanelOpen}
          onClose={() => setIsContextPanelOpen(false)}
          title="Settings"
        >
          <ContextPanel />
        </BottomSheet>

        {/* Settings Dialog */}
        {isSettingsOpen && (
          <Suspense fallback={null}>
            <SettingsDialog
              isOpen={isSettingsOpen}
              onClose={() => setIsSettingsOpen(false)}
            />
          </Suspense>
        )}

        {/* Support Chat */}
        {isSupportOpen && (
          <Suspense fallback={null}>
            <SupportChat
              isOpen={isSupportOpen}
              onClose={() => setIsSupportOpen(false)}
            />
          </Suspense>
        )}

        {/* Document Ingestion Overlay */}
        {isUploadModalOpen && (
          <div className="fixed inset-0 z-[60] flex items-center justify-center p-4 bg-[hsl(var(--foreground)/0.15)] animate-fade-in">
            <div className="absolute inset-0" onClick={() => setUploadModalOpen(false)} />
            <div className="relative w-full bg-[hsl(var(--card))] rounded-2xl shadow-lg border border-[hsl(var(--border))] overflow-hidden">
              <div className="p-6">
                <div className="flex justify-between items-center mb-4">
                  <h2 className="text-xl font-bold">Import PII Document</h2>
                  <button
                    onClick={() => setUploadModalOpen(false)}
                    className="p-2 rounded-full hover:bg-[hsl(var(--secondary))] transition-colors"
                  >
                    <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                    </svg>
                  </button>
                </div>
                <Suspense fallback={<div className="py-8 text-center text-sm text-muted-foreground">Loading...</div>}>
                  <DocumentUploadWidget
                    conversationId={currentConversationId || 'default'}
                    existingPersons={people}
                    onProcessComplete={() => {
                      // Optional: close or show success
                    }}
                  />
                </Suspense>
              </div>
            </div>
          </div>
        )}

        <LegalDisclaimer />
      </div>
    );
  }

  // Desktop Layout
  return (
    <>
      <WorkspaceLayout
        sidebar={
          <Sidebar
            onSettingsClick={() => setIsSettingsOpen(true)}
            onSupportClick={() => setIsSupportOpen(true)}
          />
        }
        chat={<ChatWindow />}
        contextPanel={<ContextPanel />}
      />

      {/* Settings Dialog */}
      {isSettingsOpen && (
        <Suspense fallback={null}>
          <SettingsDialog
            isOpen={isSettingsOpen}
            onClose={() => setIsSettingsOpen(false)}
          />
        </Suspense>
      )}

      {/* Support Chat */}
      {isSupportOpen && (
        <Suspense fallback={null}>
          <SupportChat
            isOpen={isSupportOpen}
            onClose={() => setIsSupportOpen(false)}
          />
        </Suspense>
      )}

      {/* Document Ingestion Overlay */}
      {isUploadModalOpen && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center p-6 bg-[hsl(var(--foreground)/0.15)] animate-fade-in">
          <div className="absolute inset-0" onClick={() => setUploadModalOpen(false)} />
          <div className="relative w-full max-w-2xl bg-[hsl(var(--card))] rounded-2xl shadow-lg border border-[hsl(var(--border))] overflow-hidden">
            <div className="p-8">
              <div className="flex justify-between items-center mb-6">
                <h2 className="text-2xl font-bold">Import PII Document</h2>
                <button
                  onClick={() => setUploadModalOpen(false)}
                  className="p-2 rounded-full hover:bg-[hsl(var(--secondary))] transition-colors"
                >
                  <svg className="h-6 w-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>
              </div>
              <Suspense fallback={<div className="py-8 text-center text-sm text-muted-foreground">Loading...</div>}>
                <DocumentUploadWidget
                  conversationId={currentConversationId || 'default'}
                  existingPersons={people}
                  onProcessComplete={() => {
                    // Optional: close or show success
                  }}
                />
              </Suspense>
            </div>
          </div>
        </div>
      )}

      {/* Auto-update notification */}
      <UpdateNotification />

      {/* Legal disclaimer (Normattiva build only) */}
      <LegalDisclaimer />
    </>
  );
}

function App() {
  // Apply theme based on system preference
  useEffect(() => {
    const prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
    document.documentElement.classList.toggle("dark", prefersDark);

    const handler = (e: MediaQueryListEvent) => {
      document.documentElement.classList.toggle("dark", e.matches);
    };

    const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
    mediaQuery.addEventListener("change", handler);
    return () => mediaQuery.removeEventListener("change", handler);
  }, []);

  return <MainApp />;
}

export default App;
