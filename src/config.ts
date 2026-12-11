// -----------------------------------------------------------------------------
// Codam Coding College, Amsterdam @ 2022-2026.
// See README in the root project for more information.
// -----------------------------------------------------------------------------

import { MissingConfigFileError, readConfigFile } from "./utils/configfile";

/*============================================================================*/

namespace Configuration {
	function read(): string {
		try {
			return readConfigFile("./config.json", "config.json is part of the repository. In Docker, mount it at /app/config.json.");
		} catch (error) {
			if (!(error instanceof MissingConfigFileError)) throw error;

			console.error(error.message);
			process.exit(1);
		}
	}

	export const file = read();

	export interface Layout {
		sentryID: number;
		campusID: number;
		cursusID: number;
		botID: number;
		groupID: number;
		poolID: number;
		lockExpirationDays: number;
		staffLockExpirationDays?: number;
		randomEvalChance: number;
		logOutput: string;
		dbPath: string;
		projects: { id: number; name: string; staffOnly?: boolean; alwaysRequired?: boolean }[];
		blocked: { studentA: string; studentB: string }[];

		/** Staff do the Peer++ evaluations of staff-only projects. */
		staff?: StaffMember[];

		/** @deprecated Replaced by staff. Still notified of bookings and removed locks. */
		staffSlackIDs?: string[];
	}

	export interface StaffMember {
		slackID: string;
		intraLogin: string;
		/** Also notify of bookings, cancellations and removed locks. Defaults to false. */
		notifyOnChanges?: boolean;
	}

	/** Rejects staff entries that cannot be matched to a Slack user and an Intra login, or have a malformed option. */
	export function validateStaff(config: Layout) {
		const invalid = (config.staff ?? []).filter(
			(member) =>
				typeof member.slackID !== "string" ||
				member.slackID === "" ||
				typeof member.intraLogin !== "string" ||
				member.intraLogin === "" ||
				(member.notifyOnChanges !== undefined && typeof member.notifyOnChanges !== "boolean")
		);
		if (invalid.length === 0) return;

		throw new Error(
			`config.json: every staff member needs a slackID and an intraLogin, and notifyOnChanges must be true or false. Offending entries: ${JSON.stringify(invalid)}`
		);
	}

	export function warnAboutStaff(config: Layout) {
		if (config.staffSlackIDs !== undefined) {
			console.warn('config.json: staffSlackIDs is deprecated, move these staff members to staff with their slackID, intraLogin and "notifyOnChanges": true.');
		}

		const staffOnly = config.projects.filter((project) => project.staffOnly === true);
		if (staffOnly.length > 0 && (config.staff ?? []).length === 0) {
			console.warn(`config.json: ${staffOnly.map((project) => project.name).join(", ")} need staff for their Peer++ evaluations, but no staff are configured.`);
		}
	}

	/**
	 * Rejects project names containing whitespace. The Slack commands take several projects
	 * separated by a space, so a name with a space in it could never be typed on its own.
	 * Use underscores instead, as the rest of the names do.
	 */
	export function validateProjectNames(config: Layout) {
		const invalid = config.projects.filter((project) => /\s/.test(project.name));
		if (invalid.length === 0) return;

		throw new Error(
			`config.json: project names cannot contain whitespace, use underscores instead. Offending project(s): ` +
				invalid.map((project) => `${project.id} "${project.name}"`).join(", ")
		);
	}
}

/** The configuration file that stores parameters for the behaviour of the bot */
export const Config: Configuration.Layout = JSON.parse(Configuration.file);

Configuration.validateProjectNames(Config);
Configuration.validateStaff(Config);
Configuration.warnAboutStaff(Config);

/*============================================================================*/

/** The staff configured in the config. */
export namespace Staff {
	/** Everyone to notify of bookings, cancellations and removed locks. */
	export function reportSlackIDs(): string[] {
		const subscribed = members()
			.filter((member) => member.notifyOnChanges === true)
			.map((member) => member.slackID);
		return [...new Set([...subscribed, ...(Config.staffSlackIDs ?? [])])];
	}

	/** The staff members that do the Peer++ evaluations of staff-only projects. */
	export function members(): Configuration.StaffMember[] {
		return Config.staff ?? [];
	}

	/** Whether the user is a staff member, matched on either their Slack ID or their Intra login. */
	export function includes(user: { slackUID?: string; intraLogin?: string }): boolean {
		return members().some((member) => member.slackID === user.slackUID || member.intraLogin === user.intraLogin);
	}
}

/*============================================================================*/

/**
 * Looking projects up, by the id Intra knows them by and by the name the bot calls them.
 *
 * The config can list the same name under several ids, because Intra splits a project
 * that students see as one over multiple entries. The bot hides that: a user always
 * favorites, books and sees a name, which stands for every id behind it.
 */
export namespace Projects {
	/** The name of every project, lowercased, listed once even when several ids share it. */
	export function names(): string[] {
		return [...new Set(Config.projects.map((project) => project.name.toLowerCase()))];
	}

	/** Whether only staff may evaluate the project with the given lowercased name. */
	export function isStaffOnly(name: string): boolean {
		return Config.projects.some((project) => project.name.toLowerCase() === name && project.staffOnly === true);
	}

	/** Whether every final evaluation of the project with the given lowercased name needs a Peer++ evaluation. */
	export function isAlwaysRequired(name: string): boolean {
		return Config.projects.some((project) => project.name.toLowerCase() === name && project.alwaysRequired === true);
	}

	/** What the team should do while waiting for its Peer++ evaluation on the project with the given lowercased name. */
	export function waitInstructions(name: string): string {
		return isStaffOnly(name)
			? "Staff do the Peer++ evaluations of this project: a staff member will contact you to schedule the evaluation."
			: "Wait for a Peer++ evaluator to book an evaluation with you - they will contact you.";
	}

	/** How many days a lock on the given project lasts. Staff-only projects default to 3. */
	export function lockExpirationDays(projectID: number): number {
		return isStaffOnly(nameOf(projectID) ?? "") ? Config.staffLockExpirationDays ?? 3 : Config.lockExpirationDays;
	}

	/** How many days the longest-lasting lock lasts. */
	export function longestLockExpirationDays(): number {
		return Math.max(...Config.projects.map((project) => lockExpirationDays(project.id)), Config.lockExpirationDays);
	}

	/** The name the bot calls the given project, or undefined when the config does not list it. */
	export function nameOf(projectID: number): string | undefined {
		return Config.projects.find((project) => project.id === projectID)?.name.toLowerCase();
	}

	/**
	 * Strips what users paste around a project name. Every command prints project names wrapped
	 * in backticks, so copying one straight out of `/projects` hands the bot ``libft`` — which
	 * matches nothing, and mangles the reply that echoes it, because Slack pairs the backticks
	 * with the ones the bot added itself.
	 *
	 * No project name contains one of these characters, so dropping them cannot hide a real name.
	 */
	export function clean(given: string): string {
		return given.replace(/[`'"]/g, "").trim().toLowerCase();
	}

	/**
	 * Resolves what a user typed to a project of the config.
	 * @returns The name lowercased and every id behind it, or undefined when it is not a project.
	 */
	export function find(given: string): { name: string; ids: number[] } | undefined {
		const name = clean(given);
		const ids = Config.projects.filter((project) => project.name.toLowerCase() === name).map((project) => project.id);

		return ids.length > 0 ? { name, ids } : undefined;
	}
}

/*============================================================================*/
