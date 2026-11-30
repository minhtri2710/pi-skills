import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import config from "./extensions/config.ts";
import skillsCatalog from "./extensions/skills-catalog.ts";

export default function piConfig(pi: ExtensionAPI) {
	skillsCatalog(pi);
	config(pi);
}
