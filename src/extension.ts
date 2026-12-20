import * as vscode from "vscode";
import {
  openDashboard,
  pauseTracking,
  resumeTracking,
  revokeDevice,
  runActivate,
  runDoctor,
} from "./commands";
import { maybeAskToConnect } from "./connect-prompt";
import { cliPath, ensureCli, scheduleAutoUpgrade } from "./dependencies";
import { editorId } from "./editor";
import { createReporter } from "./report";
import { readDeviceToken } from "./today";
import { Tracker } from "./tracker";

let tracker: Tracker | undefined;

export async function activate(context: vscode.ExtensionContext) {
  const output = vscode.window.createOutputChannel("inlinr");
  context.subscriptions.push(output);
  // Failures the CLI cannot report itself, sent only while VS Code's
  // telemetry is on and never from a development host.
  const report = createReporter({
    enabled: () =>
      vscode.env.isTelemetryEnabled &&
      context.extensionMode === vscode.ExtensionMode.Production,
    store: context.globalState,
    version: context.extension.packageJSON.version ?? "0.0.0",
    editor: editorId(),
  });

  try {
    await ensureCli(context, output);
  } catch (err) {
    output.appendLine(`[boot] CLI download failed: ${err}`);
    report("cli-download", err);
    vscode.window.showErrorMessage(
      "inlinr couldn't download its CLI. Run `inlinr: Doctor` after checking your connection.",
    );
    return;
  }

  tracker = new Tracker(cliPath(context), output, report);
  context.subscriptions.push(tracker);
  context.subscriptions.push(scheduleAutoUpgrade(context, output, report));

  context.subscriptions.push(
    vscode.commands.registerCommand("inlinr.signIn", () =>
      runActivate(
        cliPath(context),
        output,
        () => tracker?.refreshStatusBarTotal(),
        report,
      ),
    ),
    vscode.commands.registerCommand("inlinr.signOut", () =>
      revokeDevice(cliPath(context), output),
    ),
    vscode.commands.registerCommand("inlinr.dashboard", () => openDashboard()),
    vscode.commands.registerCommand("inlinr.doctor", () =>
      runDoctor(cliPath(context), output),
    ),
    vscode.commands.registerCommand("inlinr.pause", () =>
      pauseTracking(cliPath(context), output, () =>
        tracker?.refreshStatusBarTotal(),
      ),
    ),
    vscode.commands.registerCommand("inlinr.resume", () =>
      resumeTracking(cliPath(context), output, () =>
        tracker?.refreshStatusBarTotal(),
      ),
    ),
    vscode.commands.registerCommand("inlinr.toggleStatusBar", () =>
      tracker?.toggleStatusBar(),
    ),
  );

  // Asked by the focused window only: each open window runs its own copy of
  // the extension, and several would each show the notification. A window
  // that starts in the background asks when it first gets the focus, after
  // reading again whether another window already asked. Not awaited: the
  // notification stays until it is answered.
  const askToConnect = () =>
    maybeAskToConnect({
      store: context.globalState,
      connected: async () => (await readDeviceToken()) !== null,
      enabled: () =>
        vscode.workspace
          .getConfiguration("inlinr")
          .get<boolean>("enabled", true),
      ask: (message, ...choices) =>
        vscode.window.showInformationMessage(message, ...choices),
      signIn: () => vscode.commands.executeCommand("inlinr.signIn"),
    }).catch((err) => output.appendLine(`[connect] ${err}`));
  if (vscode.window.state.focused) {
    void askToConnect();
  } else {
    const onFocus = vscode.window.onDidChangeWindowState((state) => {
      if (!state.focused) return;
      onFocus.dispose();
      void askToConnect();
    });
    context.subscriptions.push(onFocus);
  }
}

// VS Code waits a few seconds for this promise when it closes: long enough
// for one CLI run, so the last beats are not left in memory.
export async function deactivate(): Promise<void> {
  const t = tracker;
  if (!t) return;
  await Promise.race([
    t.flushNow().catch(() => undefined),
    new Promise((resolve) => setTimeout(resolve, 4_000)),
  ]);
  t.dispose();
}
