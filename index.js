import config from "./extensions/config.js";
import skillsCatalog from "./extensions/skills-catalog.js";

export default function piConfig(pi) {
	skillsCatalog(pi);
	config(pi);
}
