import {
    PickLeagueLevel,
    PlayerLeagueLevel,
    TeamStatus,
    TradeItemType,
    TradeParticipantType,
    TradeStatus,
} from "@prisma/client";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import DraftPickDAO from "../../../../DAO/v2/DraftPickDAO";
import ObanDAO from "../../../../DAO/v2/ObanDAO";
import PlayerDAO from "../../../../DAO/v2/PlayerDAO";
import TeamDAO from "../../../../DAO/v2/TeamDAO";
import TradeDAO from "../../../../DAO/v2/TradeDAO";
import logger from "../../../../bootstrap/logger";
import { getOwnerNotificationPrefs } from "../../../../utils/userNotificationPrefs";
import { extractTraceContext } from "../../../../utils/tracing";
import { normalizeV3BaseUrl, shouldUseV3TradeLinkForEmail } from "../../../../utils/v3TradeLinkEmailAllowlist";
import { createTradeActionToken } from "../utils/tradeActionTokens";
import { protectedProcedure, router, withTracing } from "../utils/trpcHelpers";

const pageWindowInput = {
    skip: z.number().int().min(0).default(0),
    take: z.number().int().min(1).max(50).default(20),
};

const teamIdentitySchema = z.object({
    id: z.string().uuid(),
    name: z.string(),
});

const teamSearchOutputSchema = z.object({
    teams: z.array(
        teamIdentitySchema.extend({
            owners: z.array(
                z.object({
                    id: z.string().uuid(),
                    displayName: z.string().nullable(),
                    csvName: z.string().nullable(),
                })
            ),
        })
    ),
});

const playerSearchOutputSchema = z.object({
    players: z.array(
        z.object({
            id: z.string().uuid(),
            name: z.string(),
            level: z.nativeEnum(PlayerLeagueLevel).nullable(),
            mlbTeam: z.string().nullable(),
            recordedOwner: teamIdentitySchema.nullable(),
            ownedByPreferred: z.boolean(),
        })
    ),
    total: z.number().int().min(0),
    skip: z.number().int().min(0),
    take: z.number().int().min(1).max(50),
});

const pickSearchOutputSchema = z.object({
    picks: z.array(
        z.object({
            id: z.string().uuid(),
            season: z.number().int(),
            type: z.nativeEnum(PickLeagueLevel),
            round: z.number(),
            pickNumber: z.number().int().nullable(),
            currentOwner: teamIdentitySchema.nullable(),
            originalOwner: teamIdentitySchema.nullable(),
            ownedByPreferred: z.boolean(),
        })
    ),
    total: z.number().int().min(0),
    skip: z.number().int().min(0),
    take: z.number().int().min(1).max(50),
});

const tradeProposalInputSchema = z
    .object({
        participants: z.array(z.string().uuid()).min(2).max(50),
        items: z
            .array(
                z.object({
                    type: z.enum(["PLAYER", "PICK"]),
                    assetId: z.string().uuid(),
                    senderTeamId: z.string().uuid(),
                    recipientTeamId: z.string().uuid(),
                })
            )
            .min(1)
            .max(500),
    })
    .superRefine((proposal, ctx) => {
        if (new Set(proposal.participants).size !== proposal.participants.length) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: "Participants must be unique",
                path: ["participants"],
            });
        }

        const participantIds = new Set(proposal.participants);
        const assetKeys = new Set<string>();

        proposal.items.forEach((item, index) => {
            if (item.senderTeamId === item.recipientTeamId) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    message: "An asset cannot be sent to the same team that sends it",
                    path: ["items", index, "recipientTeamId"],
                });
            }

            if (!participantIds.has(item.senderTeamId)) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    message: "Sender must be a trade participant",
                    path: ["items", index, "senderTeamId"],
                });
            }

            if (!participantIds.has(item.recipientTeamId)) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    message: "Recipient must be a trade participant",
                    path: ["items", index, "recipientTeamId"],
                });
            }

            const assetKey = `${item.type}:${item.assetId}`;
            if (assetKeys.has(assetKey)) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    message: "Each asset can only appear once in a trade",
                    path: ["items", index, "assetId"],
                });
            }
            assetKeys.add(assetKey);
        });
    });

const createAndRequestOutputSchema = z.object({
    tradeId: z.string().uuid(),
});

const searchTeamsInputSchema = z.object({
    q: z.string().trim().max(100).optional(),
    excludeTeamIds: z.array(z.string().uuid()).max(50).default([]),
});

const searchPlayersInputSchema = z.object({
    q: z.string().trim().max(100).optional(),
    level: z.nativeEnum(PlayerLeagueLevel).optional(),
    preferredOwnerTeamId: z.string().uuid().optional(),
    ...pageWindowInput,
});

const searchPicksInputSchema = z.object({
    season: z.number().int().min(1900).max(2200).optional(),
    type: z.nativeEnum(PickLeagueLevel).optional(),
    round: z.number().positive().max(100).optional(),
    preferredOwnerTeamId: z.string().uuid().optional(),
    ...pageWindowInput,
});

async function enqueueTradeRequestNotifications(
    tradeId: string,
    trade: Awaited<ReturnType<TradeDAO["getTradeById"]>>,
    prisma: Parameters<typeof getOwnerNotificationPrefs>[0]
): Promise<void> {
    const obanDao = new ObanDAO(prisma.obanJob);
    const traceContext = extractTraceContext() || undefined;
    const v3BaseDomain = normalizeV3BaseUrl(process.env.V3_BASE_URL);
    const notificationSettingsUrl = v3BaseDomain ? `${v3BaseDomain}/dashboard` : undefined;
    const recipientOwners = trade.tradeParticipants
        .filter(participant => participant.participantType === TradeParticipantType.RECIPIENT)
        .flatMap(participant => participant.team?.owners ?? []);
    const ownerPrefs = await getOwnerNotificationPrefs(
        prisma,
        recipientOwners.map(owner => owner.id)
    );
    const notifications: {
        userId: string;
        emailEnabled: boolean;
        discordDmEnabled: boolean;
        acceptUrl: string;
        declineUrl: string;
    }[] = [];

    for (const owner of recipientOwners) {
        if (!owner.id) continue;

        const prefs = ownerPrefs.get(owner.id);
        let acceptUrl: string;
        let declineUrl: string;
        if (shouldUseV3TradeLinkForEmail(owner.email) && v3BaseDomain) {
            const [acceptToken, declineToken] = await Promise.all([
                createTradeActionToken({ userId: owner.id, tradeId, action: "accept" }),
                createTradeActionToken({ userId: owner.id, tradeId, action: "decline" }),
            ]);
            acceptUrl = `${v3BaseDomain}/trades/${tradeId}?action=accept&token=${acceptToken}`;
            declineUrl = `${v3BaseDomain}/trades/${tradeId}?action=decline&token=${declineToken}`;
        } else {
            const baseUrl = process.env.BASE_URL ?? "";
            acceptUrl = `${baseUrl}/trade/${tradeId}/accept`;
            declineUrl = `${baseUrl}/trade/${tradeId}/reject`;
        }

        notifications.push({
            userId: owner.id,
            emailEnabled: !!owner.email && prefs?.emailEnabled !== false,
            discordDmEnabled: prefs?.discordDmEnabled ?? false,
            acceptUrl,
            declineUrl,
        });
    }

    const jobs: { userId: string; channel: string; job: Promise<unknown> }[] = [];
    for (const notification of notifications) {
        const { userId, acceptUrl, declineUrl } = notification;
        if (notification.emailEnabled) {
            jobs.push({
                userId,
                channel: "email",
                job: obanDao.enqueueTradeRequestEmail(tradeId, userId, acceptUrl, declineUrl, traceContext),
            });
        }
        if (notification.discordDmEnabled) {
            jobs.push({
                userId,
                channel: "Discord DM",
                job: obanDao.enqueueTradeRequestDm(
                    tradeId,
                    userId,
                    acceptUrl,
                    declineUrl,
                    traceContext,
                    notificationSettingsUrl
                ),
            });
        }
    }

    const results = await Promise.allSettled(jobs.map(({ job }) => job));
    const failures: string[] = [];
    results.forEach((result, index) => {
        const { userId, channel } = jobs[index];
        if (result.status === "rejected") {
            failures.push(`${channel} for user ${userId}`);
            logger.error(`[trades.builder.createAndRequest] Failed to enqueue ${channel}`, {
                tradeId,
                userId,
                error: result.reason instanceof Error ? result.reason.message : "Unknown rejection reason",
            });
        } else {
            logger.info(`[trades.builder.createAndRequest] Enqueued ${channel}`, { tradeId, userId });
        }
    });

    if (failures.length > 0) {
        throw new Error(`Notification enqueue failed for ${failures.join(", ")}`);
    }
}

export const tradeBuilderRouter = router({
    searchTeams: protectedProcedure
        .input(searchTeamsInputSchema)
        .output(teamSearchOutputSchema)
        .query(
            withTracing("trpc.trades.builder.searchTeams", async (input, ctx) => {
                const teams = await new TeamDAO(ctx.prisma.team).searchTeams({
                    q: input.q ?? "",
                    excludeTeamIds: input.excludeTeamIds,
                });
                return {
                    teams: teams
                        .filter(team => team.status === TeamStatus.ACTIVE)
                        .map(team => ({
                            id: team.id,
                            name: team.name,
                            owners: team.owners.map(owner => ({
                                id: owner.id,
                                displayName: owner.displayName,
                                csvName: owner.csvName,
                            })),
                        })),
                };
            })
        ),
    searchPlayers: protectedProcedure
        .input(searchPlayersInputSchema)
        .output(playerSearchOutputSchema)
        .query(
            withTracing("trpc.trades.builder.searchPlayers", async (input, ctx) => {
                const { players, total } = await new PlayerDAO(ctx.prisma.player).searchPlayers({
                    search: input.q,
                    league: input.level,
                    preferredOwnerTeamId: input.preferredOwnerTeamId,
                    skip: input.skip,
                    take: input.take,
                });
                return {
                    players: players.map(player => ({
                        id: player.id,
                        name: player.name,
                        level: player.league,
                        mlbTeam: player.mlbTeam,
                        recordedOwner: player.ownerTeam
                            ? { id: player.ownerTeam.id, name: player.ownerTeam.name }
                            : null,
                        ownedByPreferred:
                            !!input.preferredOwnerTeamId && player.leagueTeamId === input.preferredOwnerTeamId,
                    })),
                    total,
                    skip: input.skip,
                    take: input.take,
                };
            })
        ),
    searchPicks: protectedProcedure
        .input(searchPicksInputSchema)
        .output(pickSearchOutputSchema)
        .query(
            withTracing("trpc.trades.builder.searchPicks", async (input, ctx) => {
                const { picks, total } = await new DraftPickDAO(ctx.prisma.draftPick).searchEligiblePicks({
                    year: input.season,
                    type: input.type,
                    round: input.round,
                    preferredOwnerTeamId: input.preferredOwnerTeamId,
                    skip: input.skip,
                    take: input.take,
                });
                return {
                    picks: picks.map(pick => ({
                        id: pick.id,
                        season: pick.season,
                        type: pick.type,
                        round: Number(pick.round),
                        pickNumber: pick.pickNumber,
                        currentOwner: pick.currentOwner
                            ? { id: pick.currentOwner.id, name: pick.currentOwner.name }
                            : null,
                        originalOwner: pick.originalOwner
                            ? { id: pick.originalOwner.id, name: pick.originalOwner.name }
                            : null,
                        ownedByPreferred:
                            !!input.preferredOwnerTeamId && pick.currentOwnerId === input.preferredOwnerTeamId,
                    })),
                    total,
                    skip: input.skip,
                    take: input.take,
                };
            })
        ),
    createAndRequest: protectedProcedure
        .input(tradeProposalInputSchema)
        .output(createAndRequestOutputSchema)
        .mutation(
            withTracing("trpc.trades.builder.createAndRequest", async (input, ctx) => {
                const userId = ctx.session?.user;
                if (!userId) {
                    throw new TRPCError({ code: "UNAUTHORIZED", message: "Authenticated user has no ID" });
                }

                const ownershipWarnings: string[] = [];
                const trade = await ctx.prisma.$transaction(async tx => {
                    const teams = await tx.team.findMany({
                        where: { id: { in: input.participants } },
                        select: {
                            id: true,
                            status: true,
                            owners: { select: { id: true } },
                        },
                    });
                    const teamById = new Map(teams.map(team => [team.id, team]));
                    const creatorTeam = teamById.get(input.participants[0]);
                    if (!creatorTeam) {
                        throw new TRPCError({ code: "BAD_REQUEST", message: "Creator team was not found" });
                    }
                    if (!creatorTeam.owners.some(owner => owner.id === userId)) {
                        throw new TRPCError({
                            code: "FORBIDDEN",
                            message: "You must own the creator team to request this trade",
                        });
                    }
                    if (
                        teams.length !== input.participants.length ||
                        teams.some(team => team.status !== TeamStatus.ACTIVE)
                    ) {
                        throw new TRPCError({
                            code: "BAD_REQUEST",
                            message: "All trade participants must be active teams",
                        });
                    }

                    const playerIds = input.items.filter(item => item.type === "PLAYER").map(item => item.assetId);
                    const pickIds = input.items.filter(item => item.type === "PICK").map(item => item.assetId);
                    const [players, picks] = await Promise.all([
                        playerIds.length
                            ? tx.player.findMany({
                                  where: { id: { in: playerIds } },
                                  select: { id: true, leagueTeamId: true },
                              })
                            : Promise.resolve<{ id: string; leagueTeamId: string | null }[]>([]),
                        pickIds.length
                            ? tx.draftPick.findMany({
                                  where: { id: { in: pickIds } },
                                  select: { id: true, currentOwnerId: true },
                              })
                            : Promise.resolve<{ id: string; currentOwnerId: string | null }[]>([]),
                    ]);
                    const playerById = new Map(players.map(player => [player.id, player]));
                    const pickById = new Map(picks.map(pick => [pick.id, pick]));
                    for (const item of input.items) {
                        const ownerId =
                            item.type === "PLAYER"
                                ? playerById.get(item.assetId)?.leagueTeamId
                                : pickById.get(item.assetId)?.currentOwnerId;
                        if (ownerId === undefined) {
                            throw new TRPCError({
                                code: "BAD_REQUEST",
                                message: "One or more trade assets no longer exist",
                            });
                        }
                        if (ownerId !== item.senderTeamId) {
                            ownershipWarnings.push(`${item.type}:${item.assetId}`);
                        }
                    }

                    return tx.trade.create({
                        data: {
                            status: TradeStatus.REQUESTED,
                            tradeParticipants: {
                                create: input.participants.map((teamId, index) => ({
                                    teamId,
                                    participantType:
                                        index === 0 ? TradeParticipantType.CREATOR : TradeParticipantType.RECIPIENT,
                                })),
                            },
                            tradeItems: {
                                create: input.items.map(item => ({
                                    tradeItemType: item.type === "PLAYER" ? TradeItemType.PLAYER : TradeItemType.PICK,
                                    tradeItemId: item.assetId,
                                    senderId: item.senderTeamId,
                                    recipientId: item.recipientTeamId,
                                })),
                            },
                        },
                        select: { id: true },
                    });
                });

                if (ownershipWarnings.length > 0) {
                    logger.warn("[trades.builder.createAndRequest] Trade contains ownership mismatches", {
                        tradeId: trade.id,
                        assets: ownershipWarnings,
                    });
                }

                try {
                    const hydratedTrade = await new TradeDAO(ctx.prisma.trade).getTradeById(trade.id);
                    await enqueueTradeRequestNotifications(trade.id, hydratedTrade, ctx.prisma);
                } catch (error) {
                    logger.error(
                        "[trades.builder.createAndRequest] Trade committed but notification scheduling failed",
                        {
                            tradeId: trade.id,
                            error,
                        }
                    );
                    throw new TRPCError({
                        code: "INTERNAL_SERVER_ERROR",
                        message:
                            "The trade was created, but notification scheduling failed. Contact support before retrying.",
                        cause: error,
                    });
                }

                return { tradeId: trade.id };
            })
        ),
});

export const tradeBuilderSchemas = {
    searchTeamsInputSchema,
    searchPlayersInputSchema,
    searchPicksInputSchema,
    teamSearchOutputSchema,
    playerSearchOutputSchema,
    pickSearchOutputSchema,
    tradeProposalInputSchema,
    createAndRequestOutputSchema,
};
