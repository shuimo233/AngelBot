"""Scripted native conversation presentation and queued-message restart journeys."""

import json
import os
from pathlib import Path

from desktop_e2e import desktop_environment, run_native_spec
from native_uia_smoke import desktop_runtime_directory


def run_conversation_presentation(root: Path, prepare_binary, configure_port,
                                  skip_build: bool, *, composer_queue: bool = False, keep_data: bool = False) -> int:
    journey = "composer-queue" if composer_queue else "conversation-presentation"
    evidence = root / "src-tauri/target/e2e" / journey
    evidence.mkdir(parents=True, exist_ok=True)
    replies = [{"type": "pending"}, {"type": "pending"}] if composer_queue else [
        {"type": "text", "text": "native-ui-idle-ok", "expectUserContentIncludes": ["native-ui-idle"]},
        {"type": "pending"},
    ]
    npx = "npx.cmd" if os.name == "nt" else "npx"
    with desktop_runtime_directory(f"angelbot-{journey}-", keep_data) as runtime:
        if keep_data:
            print(f"Isolated {journey} data retained: {runtime}", flush=True)
        for phase in ("first", "reopen"):
            env = desktop_environment(runtime)
            env.update({
                "ANGELBOT_DESKTOP_E2E_SUITE": journey,
                # This phase also keeps the native test window unfocused with DevTools closed.
                "ANGELBOT_DESKTOP_E2E_MODEL_RECOVERY": phase,
                "ANGELBOT_DESKTOP_E2E_RECOVERY_EVIDENCE_DIR": str(evidence),
                "ANGELBOT_DESKTOP_E2E_MODEL_SCRIPT": json.dumps(replies),
            })
            prepare_binary(npx, env, skip_build or phase == "reopen")
            configure_port(env)
            run_native_spec(root, npx, env)
    print(f"Native {journey} evidence: {evidence}", flush=True)
    return 0
