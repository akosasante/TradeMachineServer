import { Server } from "http";
import { hashSync } from "bcryptjs";
import {
    PickLeagueLevel,
    TeamStatus,
    TradeItemType,
    TradeParticipantType,
    TradeStatus,
    UserRole,
    UserStatus,
} from "@prisma/client";
import logger from "../../../src/bootstrap/logger";
import startServer from "../../../src/bootstrap/app";
import { clearPrismaDb, clearRedisTestData, encodeTrpcHttpGetInput, trpcV2LoggedIn } from "../helpers";
import initializeDb, { ExtendedPrismaClient } from "../../../src/bootstrap/prisma-db";
import { handleExitInTest, registerCleanupCallback } from "../../../src/bootstrap/shutdownHandler";

let app: Server;
let prisma: ExtendedPrismaClient;

const PASSWORD = "testpassword123";
const HASHED_PASSWORD = hashSync(PASSWORD, 1);
const originalTradeableFrom = process.env.DRAFT_PICKS_TRADEABLE_FROM;

async function createTeam(name: string, status: TeamStatus = TeamStatus.ACTIVE) {
    return prisma.team.create({ data: { name, status } });
}

async function createOwner(email: string, teamId: string) {
    return prisma.user.create({
        data: {
            email,
            password: HASHED_PASSWORD,
            displayName: "Trade Builder Owner",
            role: UserRole.OWNER,
            status: UserStatus.ACTIVE,
            teamId,
        },
    });
}

async function shutdown() {
    try {
        await handleExitInTest();
    } catch (err) {
        logger.error(`Error while shutting down: ${err}`);
    }
}

beforeAll(async () => {
    app = await startServer();
    prisma = initializeDb(process.env.DB_LOGS === "true");
    registerCleanupCallback(async () => {
        await prisma.$disconnect();
    });
});

afterAll(async () => {
    await shutdown();
    if (app) {
        app.close(() => logger.debug("CLOSED TRADE BUILDER TEST SERVER"));
    }
});

afterEach(async () => {
    if (originalTradeableFrom === undefined) {
        delete process.env.DRAFT_PICKS_TRADEABLE_FROM;
    } else {
        process.env.DRAFT_PICKS_TRADEABLE_FROM = originalTradeableFrom;
    }
    await clearRedisTestData();
    await prisma.obanJob.deleteMany({});
    await clearPrismaDb(prisma);
});

describe("tRPC trades.builder routes", () => {
    it("searchTeams returns active matches with owner identity and exclusions", async () => {
        const creatorTeam = await createTeam("Builder Search Creator");
        const resultTeam = await createTeam("Builder Search Recipient");
        await createTeam("Builder Search Inactive", TeamStatus.DISABLED);
        const creator = await createOwner("builder-search-creator@example.com", creatorTeam.id);
        const owner = await createOwner("builder-search-recipient@example.com", resultTeam.id);

        const input = encodeTrpcHttpGetInput({
            q: "Builder Search",
            excludeTeamIds: [creatorTeam.id],
        });
        const { body } = await trpcV2LoggedIn(app, creator.email, PASSWORD, agent =>
            agent.get(`/v2/trades.builder.searchTeams?input=${input}`).expect(200)
        );

        expect(body.result.data.teams).toEqual([
            {
                id: resultTeam.id,
                name: resultTeam.name,
                owners: [{ id: owner.id, displayName: owner.displayName, csvName: owner.csvName }],
            },
        ]);
    });

    it("searchPlayers ranks the preferred owner's players and preserves total/pagination", async () => {
        const preferredTeam = await createTeam("Builder Player Preferred");
        const otherTeam = await createTeam("Builder Player Other");
        const user = await createOwner("builder-player-search@example.com", preferredTeam.id);
        const preferredPlayer = await prisma.player.create({
            data: { name: "Player Z Preferred", leagueTeamId: preferredTeam.id },
        });
        await prisma.player.create({
            data: { name: "Player A Other", leagueTeamId: otherTeam.id },
        });

        const input = encodeTrpcHttpGetInput({
            q: "Player",
            preferredOwnerTeamId: preferredTeam.id,
            skip: 0,
            take: 1,
        });
        const { body } = await trpcV2LoggedIn(app, user.email, PASSWORD, agent =>
            agent.get(`/v2/trades.builder.searchPlayers?input=${input}`).expect(200)
        );

        expect(body.result.data).toMatchObject({
            players: [
                {
                    id: preferredPlayer.id,
                    name: preferredPlayer.name,
                    recordedOwner: { id: preferredTeam.id, name: preferredTeam.name },
                    ownedByPreferred: true,
                },
            ],
            total: 2,
            skip: 0,
            take: 1,
        });
    });

    it("searchPicks ranks preferred current owners and preserves total/pagination", async () => {
        process.env.DRAFT_PICKS_TRADEABLE_FROM = "1970-01-01T00:00:00.000Z";
        const preferredTeam = await createTeam("Builder Pick Preferred");
        const otherTeam = await createTeam("Builder Pick Other");
        const user = await createOwner("builder-pick-search@example.com", preferredTeam.id);
        const preferredPick = await prisma.draftPick.create({
            data: {
                round: 1,
                season: 2027,
                type: PickLeagueLevel.MAJORS,
                pickNumber: 20,
                currentOwnerId: preferredTeam.id,
            },
        });
        await prisma.draftPick.create({
            data: {
                round: 1,
                season: 2027,
                type: PickLeagueLevel.MAJORS,
                pickNumber: 1,
                currentOwnerId: otherTeam.id,
            },
        });

        const input = encodeTrpcHttpGetInput({
            season: 2027,
            preferredOwnerTeamId: preferredTeam.id,
            skip: 0,
            take: 1,
        });
        const { body } = await trpcV2LoggedIn(app, user.email, PASSWORD, agent =>
            agent.get(`/v2/trades.builder.searchPicks?input=${input}`).expect(200)
        );

        expect(body.result.data).toMatchObject({
            picks: [
                {
                    id: preferredPick.id,
                    season: 2027,
                    type: PickLeagueLevel.MAJORS,
                    currentOwner: { id: preferredTeam.id, name: preferredTeam.name },
                    ownedByPreferred: true,
                },
            ],
            total: 2,
            skip: 0,
            take: 1,
        });
    });

    it("createAndRequest atomically persists the requested trade and queues recipient notifications", async () => {
        const creatorTeam = await createTeam("Builder Request Creator");
        const recipientTeam = await createTeam("Builder Request Recipient");
        const creator = await createOwner("builder-request-creator@example.com", creatorTeam.id);
        const recipient = await createOwner("builder-request-recipient@example.com", recipientTeam.id);
        const player = await prisma.player.create({
            data: { name: "Builder Request Player", leagueTeamId: recipientTeam.id },
        });
        const pick = await prisma.draftPick.create({
            data: {
                round: 2,
                season: 2027,
                type: PickLeagueLevel.MAJORS,
                currentOwnerId: creatorTeam.id,
                originalOwnerId: creatorTeam.id,
            },
        });

        const { body } = await trpcV2LoggedIn(app, creator.email, PASSWORD, agent =>
            agent
                .post("/v2/trades.builder.createAndRequest")
                .send({
                    participants: [creatorTeam.id, recipientTeam.id],
                    items: [
                        {
                            type: TradeItemType.PLAYER,
                            assetId: player.id,
                            senderTeamId: creatorTeam.id,
                            recipientTeamId: recipientTeam.id,
                        },
                        {
                            type: TradeItemType.PICK,
                            assetId: pick.id,
                            senderTeamId: creatorTeam.id,
                            recipientTeamId: recipientTeam.id,
                        },
                    ],
                })
                .expect(200)
        );

        const trade = await prisma.trade.findUniqueOrThrow({
            where: { id: body.result.data.tradeId },
            include: { tradeParticipants: true, tradeItems: true },
        });
        expect(trade.status).toBe(TradeStatus.REQUESTED);
        expect(trade.tradeParticipants).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    teamId: creatorTeam.id,
                    participantType: TradeParticipantType.CREATOR,
                }),
                expect.objectContaining({
                    teamId: recipientTeam.id,
                    participantType: TradeParticipantType.RECIPIENT,
                }),
            ])
        );
        expect(trade.tradeItems).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    tradeItemId: player.id,
                    tradeItemType: TradeItemType.PLAYER,
                    senderId: creatorTeam.id,
                    recipientId: recipientTeam.id,
                }),
                expect.objectContaining({
                    tradeItemId: pick.id,
                    tradeItemType: TradeItemType.PICK,
                    senderId: creatorTeam.id,
                    recipientId: recipientTeam.id,
                }),
            ])
        );

        const requestEmails = await prisma.obanJob.findMany({ where: { queue: "emails" } });
        expect(
            requestEmails.some(job => {
                const args = job.args as { email_type?: string; trade_id?: string; recipient_user_id?: string };
                return (
                    args.email_type === "trade_request" &&
                    args.trade_id === trade.id &&
                    args.recipient_user_id === recipient.id
                );
            })
        ).toBe(true);
    });

    it("createAndRequest forbids users who do not own the creator team", async () => {
        const userTeam = await createTeam("Builder Unauthorized User");
        const creatorTeam = await createTeam("Builder Unauthorized Creator");
        const recipientTeam = await createTeam("Builder Unauthorized Recipient");
        const user = await createOwner("builder-unauthorized@example.com", userTeam.id);
        const player = await prisma.player.create({ data: { name: "Builder Unauthorized Player" } });

        await trpcV2LoggedIn(app, user.email, PASSWORD, agent =>
            agent
                .post("/v2/trades.builder.createAndRequest")
                .send({
                    participants: [creatorTeam.id, recipientTeam.id],
                    items: [
                        {
                            type: TradeItemType.PLAYER,
                            assetId: player.id,
                            senderTeamId: creatorTeam.id,
                            recipientTeamId: recipientTeam.id,
                        },
                    ],
                })
                .expect(403)
        );

        expect(await prisma.trade.count()).toBe(0);
    });

    it("createAndRequest rejects inactive participant teams without persisting a trade", async () => {
        const creatorTeam = await createTeam("Builder Active Creator");
        const inactiveTeam = await createTeam("Builder Inactive Recipient", TeamStatus.DISABLED);
        const user = await createOwner("builder-inactive@example.com", creatorTeam.id);
        const player = await prisma.player.create({
            data: { name: "Builder Inactive Player", leagueTeamId: creatorTeam.id },
        });

        await trpcV2LoggedIn(app, user.email, PASSWORD, agent =>
            agent
                .post("/v2/trades.builder.createAndRequest")
                .send({
                    participants: [creatorTeam.id, inactiveTeam.id],
                    items: [
                        {
                            type: TradeItemType.PLAYER,
                            assetId: player.id,
                            senderTeamId: creatorTeam.id,
                            recipientTeamId: inactiveTeam.id,
                        },
                    ],
                })
                .expect(400)
        );

        expect(await prisma.trade.count()).toBe(0);
    });
});
