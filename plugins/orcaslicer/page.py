# /// script
# requires-python = ">=3.12"
# [tool.orcaslicer.plugin]
# name = "3DPreview"
# description = "Render the latest sliced plate locally"
# author = "FDM Preview"
# version = "0.4.0"
# ///
import os
import subprocess
from html import escape

import orca

# The installer embeds the page and the one permitted command in this module.
HTML = "__HTML__"
COMMAND = "__COMMAND__"
ENDPOINT = "__SESSION__"
server = None
lifetime = None


def stop():
    global lifetime, server
    if lifetime is not None:
        os.close(lifetime)
        lifetime = None
    if server is not None:
        server.wait(timeout=2)
        server = None


def start():
    global lifetime, server, ENDPOINT
    if not COMMAND or (server is not None and server.poll() is None):
        return ENDPOINT
    stop()
    # Use raw descriptors so the plugin only needs its command permission.
    reader, writer = os.pipe()
    try:
        control, lifetime = os.pipe()
        try:
            server = subprocess.Popen(COMMAND, stdin=control, stdout=writer)
        finally:
            os.close(control)
            os.close(writer)
        ENDPOINT = os.read(reader, 256).decode().strip()
        if not ENDPOINT.startswith("ws://127.0.0.1:"):
            raise RuntimeError("Renderer failed to start")
        return ENDPOINT
    except Exception:
        stop()
        raise
    finally:
        os.close(reader)


def host_locale():
    try:
        language = orca.host.app_info().get("language")
    except (AttributeError, RuntimeError):
        return "en"
    return language if isinstance(language, str) and language else "en"


class Preview(orca.pages.PagesPluginCapabilityBase):
    def get_name(self):
        return "3DPreview"

    def get_icon(self):
        return "__ICON__"

    def get_ui(self):
        try:
            return HTML.replace("__ENDPOINT__", start()).replace(
                "__LOCALE__", escape(host_locale())
            )
        except (OSError, RuntimeError, subprocess.SubprocessError):
            return "<p>3DPreview could not start. Check the plugin permissions or reinstall it.</p>"


@orca.plugin
class Package(orca.base):
    def register_capabilities(self):
        orca.register_capability(Preview)

    def on_unload(self):
        stop()
