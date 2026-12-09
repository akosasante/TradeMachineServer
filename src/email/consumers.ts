import Bull from "bull";
import { handleEmailJob, handleTradeEmailJob } from "./processors";
import logger from "../bootstrap/logger";
import { inspect } from "util";
import Trade from "../models/trade";
import { cleanJobForLogging } from "../scheduled_jobs/job_utils";
import User from "../models/user";
import { rollbar } from "../bootstrap/rollbar";
import { recordJobMetrics } from "../scheduled_jobs/metrics";

/* eslint-disable @typescript-eslint/no-unsafe-member-access,@typescript-eslint/no-unsafe-assignment */
export async function setupEmailConsumers(): Promise<void> {
    logger.info("registering email consumers");
    const queueName = process.env.ORM_CONFIG === "staging" ? "stg_email_queue" : "email_queue"; // TODO: Should this also have a conditional for test env queue?
    const emailQueue = new Bull(queueName, {
        redis: {
            host: process.env.REDIS_IP || "localhost",
            port: Number(process.env.REDIS_PORT || 6379),
            password: process.env.REDISPASS,
            family: 4, // Force IPv4 to avoid Node 20's IPv6 preference
        },
        settings: { maxStalledCount: 0, lockDuration: 60000 },
    });
    const cleanLoggedData = (data: any) => {
        if (data.user) {
            const user: User = JSON.parse((data.user as string) || "{}");
            return {
                userId: user.id,
                userName: user.displayName,
            };
        } else if (data.trade) {
            const trade: Trade = JSON.parse((data.trade as string) || "{}");
            return {
                tradeId: trade.id,
                status: trade.status,
                participantIds: trade.tradeParticipants?.map(tp => tp.team.id),
                itemIds: trade.tradeItems?.map(ti => ti.tradeItemId),
            };
        } else {
            return JSON.stringify(data);
        }
    };
    const cleanLoggedReturn = (returnValue: any) => {
        return returnValue
            ? {
                  messageId: returnValue?.messageId,
                  code: returnValue?.code,
                  message: returnValue?.message,
                  to: returnValue?.originalMessage.to,
                  from: returnValue?.originalMessage.from,
                  subject: returnValue?.originalMessage.subject,
              }
            : "";
    };

    void emailQueue.process("reset_pass", handleEmailJob);
    void emailQueue.process("registration_email", handleEmailJob);
    void emailQueue.process("test_email", handleEmailJob);
    void emailQueue.process("request_trade", handleTradeEmailJob);
    void emailQueue.process("trade_declined", handleTradeEmailJob);
    void emailQueue.process("trade_accepted", handleTradeEmailJob);

    emailQueue.on("error", error => {
        logger.error(`Bull error during Email Worker job: ${inspect(error)}`);
        rollbar.error("Email Worker error", error);
    });

    emailQueue.on("stalled", job => {
        logger.error(
            `Bull stalled during Email Worker job: ${inspect(
                cleanJobForLogging(job, cleanLoggedReturn, cleanLoggedData)
            )}`
        );
        rollbar.error("Email Worker job stalled", cleanJobForLogging(job, cleanLoggedReturn, cleanLoggedData));
    });

    emailQueue.on("active", job => {
        logger.info(
            `Email Worker job started: ${inspect(cleanJobForLogging(job, cleanLoggedReturn, cleanLoggedData))}`
        );
    });

    emailQueue.on("completed", (job: Bull.Job) => {
        rollbar.info("Email Worker completed", cleanJobForLogging(job, cleanLoggedReturn, cleanLoggedData));
        logger.info(`Email Worker completed: ${inspect(cleanJobForLogging(job, cleanLoggedReturn, cleanLoggedData))}`);
    });

    emailQueue.on("failed", (job, err) => {
        logger.error(
            `"Email Worker failed: ${inspect(cleanJobForLogging(job, cleanLoggedReturn, cleanLoggedData))}, ${inspect(
                err
            )}`
        );
        rollbar.error("Email Worker job failed", err);
    });

    recordJobMetrics(emailQueue);

    // Wait for Bull's unawaited worker-name commands before allowing shutdown.
    await emailQueue.setWorkerName();
    logger.info("email consumers registered");
}
/* eslint-enable @typescript-eslint/no-unsafe-member-access,@typescript-eslint/no-unsafe-assignment */
