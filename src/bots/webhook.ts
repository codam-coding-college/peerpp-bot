// -----------------------------------------------------------------------------
// Codam Coding College, Amsterdam @ 2022.
// See README in the root project for more information.
// -----------------------------------------------------------------------------

import DB from "../db";
import { Env } from "../env";
import express from "express";
import { Config, Projects } from "../config";
import Intra from "../utils/intra";
import { SlackBot } from "./slackbot";
import { getFullUser } from "../utils/user";
import { IntraWebhook } from "../utils/types";
import Logger, { LogType } from "../utils/logger";
import { captureException } from "../utils/sentry";
import { Request, Response, NextFunction } from "express";
import * as Checks from "../checks/index";
import db from "../db";

/*============================================================================*/

// Intra, like many distributed systems will sometimes deliver the same webhook > 1 times
// This is where we filter those situations
async function filterAlreadyDeliveredWebhook(req: Request) {
	const headerKey = "x-delivery";
	const id = req.headers[headerKey];
	if (!id || typeof id !== "string") {
		Logger.log(`WEBHOOK: Request header "${headerKey}" has invalid value of: "${id}"`);
		return false;
	}

	const hasDelivery = await db.hasWebhookDelivery(id).catch((e) => {
		Logger.log(`WEBHOOK: Could not load from db: ${e}`);
		return false;
	});
	if (hasDelivery) {
		return true;
	}

	await db.addWebhookDelivery(id, req.body).catch((e) => {
		Logger.log(`WEBHOOK: Could not add webhook delivery to database: ${e}`);
	});

	return false;
}

/**
 * Filters for requests and sends back corresponding error.
 * @param req The incoming request.
 * @param secret The Webhook secret.
 * @returns Status code and error message.
 */
async function filterHook(req: Request, secret: string) {
	if (!req.is("application/json")) {
		return { code: 400, msg: "Content-Type is not application/json" };
	}
	if (!req.headers["x-delivery"]) {
		return { code: 400, msg: "X-Delivery header missing" };
	}
	if (!req.headers["x-secret"]) {
		return { code: 400, msg: "X-Secret header missing" };
	}
	if (req.headers["x-secret"] !== secret) {
		return { code: 412, msg: "X-Secret header incorrect" };
	}
	if (await filterAlreadyDeliveredWebhook(req)) {
		return { code: 200, msg: "Webhook already received" };
	}
	return null;
}

/**
 * Checks the corrector and the correcteds, and deletes their evaluation if
 * they are listed as blocked in the config.
 * @param hook The Intra webhook response.
 */
async function blockPotentialEvaluation(hook: IntraWebhook.Root) {
	if (!hook.user || !hook.user.login) {
		Logger.log("blockPotentialEvaluation: ignored evaluation, no corrector (hook.user.login)");
		return false;
	}

	const corrector = hook.user.login;
	const correctds = await Intra.getTeamUsers(hook.team.id);

	// Fetch the users this user is blocked with.
	const blockedUsers = Config.blocked.filter((value) => {
		return value.studentA == corrector || value.studentB == corrector;
	});

	// Check if any of the correctds is in that list, if so return true.
	let yeetIt: boolean = false;
	for (const student of correctds) {
		const matchedBlocks = blockedUsers.filter((value) => {
			return value.studentA == student.user.login || value.studentB == student.user.login;
		});

		// No match, bye felica.
		if (matchedBlocks.length == 0) continue;
		yeetIt = true;
	}
	return yeetIt;
}

/**
 * Checks whether a team that cancelled its lock still needs one.
 * @returns Why the team no longer needs a lock, or undefined when it still does.
 */
async function reasonLockNoLongerNeeded(hook: IntraWebhook.Root): Promise<string | undefined> {
	if (Projects.nameOf(hook.project.id) === undefined) {
		return "its project is no longer in the config";
	}

	const teamUsers = await Intra.getTeamUsers(hook.team.id);
	if (teamUsers[0]?.team.status === "finished") {
		return "the team already finished the project";
	}

	return undefined;
}

/*============================================================================*/

export namespace Webhook {
	/**
	 * Runs a series of checks, if any fail, a Peer++ eval will be required.
	 * @param hook The Intra webhook response.
	 * @return True if the team's final evaluation should be locked, false on error or when no check passed.
	 */
	export async function requiresLock(hook: IntraWebhook.Root) {
		if (hook.user == null) {
			Logger.log("Ignored: the scale_team has no corrector, so it is not a peer evaluation");
			return false;
		}
		if (hook.user.id == Config.botID) {
			Logger.log("Ignored: the corrector is the bot itself, so this is a Peer++ lock");
			return false;
		}
		if (!Config.projects.find((p) => p.id === hook.project.id)) {
			Logger.log(`Ignored: ProjectID ${hook.project.id} is not in the list of projects`);
			return false;
		}

		// Only the team's final evaluation gets locked, ignore any earlier one.
		const evaluations = await Intra.getEvaluations(hook.project.id, hook.scale.id, hook.team.id);
		if (evaluations.length != hook.scale.correction_number - 1) {
			Logger.log(`Ignored: ${hook.team.name} did ${evaluations.length} / ${hook.scale.correction_number} evaluations.`);
			return false;
		}

		if (Projects.isAlwaysRequired(Projects.nameOf(hook.project.id)!)) {
			Logger.log("A Peer++ evaluation is always required for this project.");
			return !(await Checks.LockPointless(hook, evaluations));
		}

		// NOTE (W2): Completely fucked up and weird endpoint btw.
		const teamUsers = await Intra.getTeamUsers(hook.team.id);
		return (await Checks.PreviousCorrectors(hook, evaluations, teamUsers)) || (await Checks.Random());
	}

	/** Locks the team's final evaluation and remembers the lock, so a cancellation of it can be recognized. */
	export async function placeLock(scaleID: number, teamID: number, projectID: number) {
		const scaleTeamID = await Intra.bookPlaceholderEval(scaleID, teamID, Projects.lockExpirationDays(projectID));
		if (scaleTeamID !== undefined) await DB.addLock(scaleTeamID, teamID);
	}

	/**
	 * Send a notification / message to each user in the team.
	 * @param hook The Intra webhook response.
	 * @param text The message to send.
	 */
	export async function sendNotification(hook: IntraWebhook.Root, text: string) {
		const response = await Intra.api.get(`/teams/${hook.team.id}`);
		if (!response.ok) {
			throw new Error(`Failed fetch team ${hook.team.id} to send notification: ${response.statusText}`);
		}

		const Team = await response.json();
		for (const teamUser of Team.users) {
			const user = await getFullUser({ intraLogin: teamUser.login, intraUID: teamUser.id });

			await SlackBot.sendMessage(user, text);
			Logger.log(`Notified user: ${user.intraLogin}`);
		}
	}
}

/*============================================================================*/

export const webhookApp = express();

webhookApp.use(express.json());
webhookApp.use(express.urlencoded({ extended: true }));
webhookApp.use((err: any, req: Request, res: Response, next: NextFunction) => {
	if (err.statusCode === 400 && "body" in err) {
		res.status(400).send({ status: 400, message: err.message });
	}
});

/*============================================================================*/

// TODO: Figure out how correction points should be handled.

// Runs whenever a ScaleTeam / Evaluation is created.
webhookApp.post("/create", async (req: Request, res: Response) => {
	Logger.log(`Incoming webhook headers: ${JSON.stringify(req.headers)}`);
	const hook: IntraWebhook.Root = req.body;
	const filter = await filterHook(req, Env.WEBHOOK_CREATE_SECRET);

	if (filter) {
		res.status(filter.code).send(filter.msg);
		return Logger.log(`Webhook: ${JSON.stringify(filter)}`);
	}

	Logger.log(`Evaluation created: ${hook.team.name} -> ${hook.project.name}`);
	if (await blockPotentialEvaluation(hook)) {
		// 42 Being epic here :D
		const evaluations = await Intra.getEvaluations(hook.project.id, hook.scale.id, hook.team.id);
		const yeetEval = evaluations.find((value) => {
			return value.id == hook.id;
		});
		if (yeetEval != undefined) {
			await Intra.deleteEvaluation(yeetEval);
			res.status(200).send();
			return Logger.log(`Evaluation cancelled: These users shouldn't evaluate each other, yikes.`);
		}
	}

	try {
		if (await DB.isTeamHandled(hook.team.id)) {
			// Team was already entered.
			Logger.log("Ignored: Create is from an expired team.");
		} else if (await Webhook.requiresLock(hook)) {
			Logger.log("Locking the final evaluation of the team!");

			// NOTE (W2): Because deleting a scale team does not give back the point later.
			// await Intra.givePointToTeam(hook.team.id);
			await Webhook.placeLock(hook.scale.id, hook.team.id, hook.project.id);
			await Webhook.sendNotification(
				hook,
				`Your \`${hook.project.name}\` has been selected for a Peer++ evaluation. ${Projects.waitInstructions(
					Projects.nameOf(hook.project.id)!
				)}\nFor more information visit: https://github.com/codam-coding-college/peerpp-bot/blob/main/ABOUT.md`
			);
			await SlackBot.notifyOfNewLock(hook.project.id, hook.scale.id, hook.team.id);
			Logger.log("Booked a Peer++ evaluation, notified users!");
		} else {
			Logger.log("Ignored: Peer++ evaluation not required");
		}
	} catch (error) {
		res.status(500).send();
		const err = error instanceof Error ? error : new Error(String(error));
		captureException(err, {
			route: "/create",
			delivery: req.headers["x-delivery"],
			teamID: hook.team.id,
			teamName: hook.team.name,
			projectID: hook.project.id,
			projectName: hook.project.name,
		});
		return Logger.log(`Something went wrong: ${err.message}`, LogType.ERROR);
	}
	res.status(204).send();
});

/*============================================================================*/

// Runs whenever a ScaleTeam / Evaluation is destroyed.
webhookApp.post("/delete", async (req: Request, res: Response) => {
	Logger.log(`Incoming webhook headers: ${JSON.stringify(req.headers)}`);
	const hook: IntraWebhook.Root = req.body;
	const filter = await filterHook(req, Env.WEBHOOK_DELETE_SECRET);
	if (filter) {
		res.status(filter.code).send(filter.msg);
		return Logger.log(`Webhook: ${JSON.stringify(filter)}`);
	}

	Logger.log(`Evaluation destroyed: ${hook.team.name} -> ${hook.project.name} -> ID: ${req.headers["x-delivery"]}`);

	try {
		if (!(await DB.removeLock(hook.id))) {
			res.status(204).send();
			return Logger.log("Ignored: the deleted evaluation is not a Peer++ lock.");
		}
		// The bot marks a team handled before it deletes the team's lock itself.
		if (await DB.isTeamHandled(hook.team.id)) {
			res.status(204).send();
			return Logger.log("Ignored: the bot removed this lock itself.");
		}

		const done = await reasonLockNoLongerNeeded(hook);
		if (done !== undefined) {
			await DB.markTeamHandled(hook.team.id);
			res.status(204).send();
			return Logger.log(`${hook.team.name} cancelled their Peer++ lock, not locking it again: ${done}`);
		}

		Logger.log(`${hook.team.name} cancelled their Peer++ lock, locking it again`, LogType.WARNING);
		await Webhook.placeLock(hook.scale.id, hook.team.id, hook.project.id);
		await Webhook.sendNotification(
			hook,
			`You cannot cancel Peer++ evaluations. Your evaluation has been re-booked. ${Projects.waitInstructions(Projects.nameOf(hook.project.id)!)}`
		);
		await SlackBot.notifyStaffOfCancelledLock(hook.team.name, hook.project.name);
		Logger.log(`Re-booked a placeholder evaluation for: ${hook.team.name} : ${hook.team.id}`);
	} catch (error) {
		res.status(500).send();
		const err = error instanceof Error ? error : new Error(String(error));
		captureException(err, {
			route: "/delete",
			delivery: req.headers["x-delivery"],
			teamID: hook.team.id,
			teamName: hook.team.name,
			projectID: hook.project.id,
			projectName: hook.project.name,
		});
		return Logger.log(`Something went wrong: ${err.message}`, LogType.ERROR);
	}
	res.status(204).send();
});

/*============================================================================*/

// Runs whenever a ScaleTeam / Evaluation is changed in some way.
webhookApp.post("/update", async (req: Request, res: Response) => {
	Logger.log(`Incoming webhook headers: ${JSON.stringify(req.headers)}`);
	const hook: IntraWebhook.Root = req.body;
	const filter = await filterHook(req, Env.WEBHOOK_UPDATE_SECRET);
	if (filter) {
		res.status(filter.code).send(filter.msg);
		return Logger.log(`Webhook: ${JSON.stringify(filter)}`);
	}

	Logger.log(`Evaluation update: ${hook.team.name} -> ${hook.project.name} -> ID: ${req.headers["x-delivery"]}`);

	try {
		const check = await DB.isTeamHandled(hook.team.id);
		if (check) {
			res.status(204).send();
			return Logger.log("Ignored: Update is from an expired team.");
		}
	} catch (error) {
		res.status(500).send();
		const err = error instanceof Error ? error : new Error(String(error));
		captureException(err, {
			route: "/update",
			stage: "isTeamHandled",
			delivery: req.headers["x-delivery"],
			teamID: hook.team.id,
			teamName: hook.team.name,
			projectID: hook.project.id,
			projectName: hook.project.name,
		});
		return Logger.log(`Something went wrong: ${err.message}`, LogType.ERROR);
	}

	// Bot was marked as absent.
	if (hook.user && hook.user.id == Config.botID && hook.truant.id !== undefined) {
		try {
			// NOTE (W2): No need to delete the scaleteam here, the cronjob will take care of it.
			await DB.markTeamHandled(hook.team.id);
		} catch (error) {
			res.status(500).send();
			const err = error instanceof Error ? error : new Error(String(error));
			captureException(err, {
				route: "/update",
				stage: "markTeamHandled (bot marked absent)",
				delivery: req.headers["x-delivery"],
				teamID: hook.team.id,
				teamName: hook.team.name,
				projectID: hook.project.id,
				projectName: hook.project.name,
			});
			return Logger.log(`Something went wrong: ${err.message}`, LogType.ERROR);
		}
		res.status(204).send();
		return Logger.log("Lock removed, the bot was manually marked absent for it.");
	}

	try {
		// Drop the lock when the team failed the project, a Peer++ evaluation is pointless then.
		const lock = (await Intra.getLocks()).find((lock) => lock.teamID == hook.team.id);

		if (lock != undefined && hook.final_mark != null && !(await Intra.markIsPass(hook.project.id, hook.final_mark))) {
			Logger.log(`Team ${lock.teamName} failed an evaluation, removing lock.`);

			await DB.markTeamHandled(hook.team.id).catch((reason) => {
				throw new Error(reason);
			});
			await Intra.deleteEvaluation(lock);
			res.status(204).send();
			return await Webhook.sendNotification(hook, `Because you failed an evaluation, your Peer++ evaluation has been removed. Good luck next time :)`);
		}
		Logger.log("Ignored: the team has not failed an evaluation, or was never locked.");
	} catch (error) {
		res.status(500).send();
		const err = error instanceof Error ? error : new Error(String(error));
		captureException(err, {
			route: "/update",
			stage: "markIsPass / deleteEvaluation",
			delivery: req.headers["x-delivery"],
			teamID: hook.team.id,
			teamName: hook.team.name,
			projectID: hook.project.id,
			projectName: hook.project.name,
		});
		return Logger.log(`Something went wrong: ${err.message}`, LogType.ERROR);
	}
	res.status(204).send();
});
