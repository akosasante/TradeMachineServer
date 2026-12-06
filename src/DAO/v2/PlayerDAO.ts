import { Player, PlayerLeagueLevel, Prisma } from "@prisma/client";
import { convertParamsToWhereQuery } from "./helpers";
import logger from "../../bootstrap/logger";
import { inspect } from "util";
import { ExtendedPrismaClient } from "../../bootstrap/prisma-db";

export type PlayerWithTeam = Player & {
    ownerTeam: { id: string; name: string; owners: { csvName: string | null }[] } | null;
};

/** The `include` clause used by every PlayerDAO read/write that hydrates the owner team. */
export const playerOwnerTeamInclude = {
    ownerTeam: { select: { id: true, name: true, owners: { select: { csvName: true } } } },
} as const;

export default class PlayerDAO {
    private readonly playerDb: ExtendedPrismaClient["player"];

    constructor(playerDb: ExtendedPrismaClient["player"] | undefined) {
        if (!playerDb) {
            throw new Error("PlayerDAO must be initialized with a PrismaClient model instance!");
        }
        this.playerDb = playerDb;
    }

    public async getAllPlayers(): Promise<Player[]> {
        return await this.playerDb.findMany({ orderBy: { id: "asc" } });
    }

    public async searchPlayers(opts?: {
        search?: string;
        league?: PlayerLeagueLevel;
        ownerTeamIds?: string[];
        preferredOwnerTeamId?: string;
        skip?: number;
        take?: number;
    }): Promise<{ players: PlayerWithTeam[]; total: number }> {
        const where: Prisma.PlayerWhereInput = {};
        if (opts?.league) where.league = opts.league;
        if (opts?.search) {
            where.name = { contains: opts.search, mode: "insensitive" };
        }
        if (opts?.ownerTeamIds && opts.ownerTeamIds.length > 0) {
            where.leagueTeamId = { in: opts.ownerTeamIds };
        }

        const skip = opts?.skip ?? 0;
        const take = opts?.take ?? 50;
        const orderBy: Prisma.PlayerOrderByWithRelationInput[] = [{ name: "asc" }, { id: "asc" }];

        if (opts?.preferredOwnerTeamId) {
            const preferredWhere: Prisma.PlayerWhereInput = {
                AND: [where, { leagueTeamId: opts.preferredOwnerTeamId }],
            };
            const otherOwnersWhere: Prisma.PlayerWhereInput = {
                AND: [
                    where,
                    {
                        OR: [{ leagueTeamId: { not: opts.preferredOwnerTeamId } }, { leagueTeamId: null }],
                    },
                ],
            };
            const [totalCount, preferredTotal] = await Promise.all([
                this.playerDb.count({ where }),
                this.playerDb.count({ where: preferredWhere }),
            ]);
            const preferredSkip = Math.min(skip, preferredTotal);
            const preferredTake = Math.min(take, Math.max(0, preferredTotal - skip));
            const otherSkip = Math.max(0, skip - preferredTotal);
            const otherTake = take - preferredTake;
            const [preferredPlayers, otherPlayers] = await Promise.all([
                preferredTake > 0
                    ? this.playerDb.findMany({
                          where: preferredWhere,
                          orderBy,
                          skip: preferredSkip,
                          take: preferredTake,
                          include: playerOwnerTeamInclude,
                      })
                    : Promise.resolve([]),
                otherTake > 0
                    ? this.playerDb.findMany({
                          where: otherOwnersWhere,
                          orderBy,
                          skip: otherSkip,
                          take: otherTake,
                          include: playerOwnerTeamInclude,
                      })
                    : Promise.resolve([]),
            ]);

            return {
                players: [...preferredPlayers, ...otherPlayers] as unknown as PlayerWithTeam[],
                total: totalCount,
            };
        }

        const [players, total] = await Promise.all([
            this.playerDb.findMany({
                where,
                orderBy,
                skip,
                take,
                include: playerOwnerTeamInclude,
            }),
            this.playerDb.count({ where }),
        ]);

        return { players: players as unknown as PlayerWithTeam[], total };
    }

    public async getPlayerById(id: string): Promise<PlayerWithTeam> {
        return (await this.playerDb.findUniqueOrThrow({
            where: { id },
            include: playerOwnerTeamInclude,
        })) as unknown as PlayerWithTeam;
    }

    public async createPlayer(data: {
        name: string;
        league?: PlayerLeagueLevel | null;
        mlbTeam?: string | null;
        playerDataId?: number | null;
        leagueTeamId?: string | null;
    }): Promise<PlayerWithTeam> {
        return (await this.playerDb.create({
            data: {
                name: data.name,
                league: data.league ?? null,
                mlbTeam: data.mlbTeam ?? null,
                playerDataId: data.playerDataId ?? null,
                leagueTeamId: data.leagueTeamId ?? null,
            },
            include: playerOwnerTeamInclude,
        })) as unknown as PlayerWithTeam;
    }

    public async updatePlayer(
        id: string,
        data: {
            name?: string;
            league?: PlayerLeagueLevel | null;
            mlbTeam?: string | null;
            playerDataId?: number | null;
            leagueTeamId?: string | null;
        }
    ): Promise<PlayerWithTeam> {
        return (await this.playerDb.update({
            where: { id },
            data,
            include: playerOwnerTeamInclude,
        })) as unknown as PlayerWithTeam;
    }

    public async deletePlayer(id: string): Promise<Player> {
        return this.playerDb.delete({ where: { id } });
    }

    public async findPlayers(params: string[]): Promise<Player[]> {
        const query = normalizePlayerQuery(convertParamsToWhereQuery(params));
        logger.debug(`finding players with normalized query: ${inspect(query)}`);

        return await this.playerDb.findMany({
            where: {
                AND: query,
            },
            orderBy: { id: "asc" },
        });
    }
}

function normalizePlayerQuery(query: { [field: string]: string }[]): { [field: string]: string }[] {
    return query.reduce((queryAcc: { [field: string]: string }[], kvp: { [field: string]: string }) => {
        const fields = Object.keys(kvp);
        if (fields.length > 1) {
            logger.error("Each query field should only have a single object");
            return [];
        }

        const field = fields[0];
        const currQuery: { [field: string]: string } = {};
        if (field === "meta") {
            // drop any queries for meta since it's a bit more complicated than a straight up where equals
            return queryAcc;
        } else if (field === "league") {
            // Prisma expects league to be "MAJORS" or "MINORS"
            if (["MAJORS", "MINORS"].includes(kvp[field].toUpperCase())) {
                currQuery[field] = kvp[field].toUpperCase();
                return [...queryAcc, currQuery];
            } else if (["MAJOR", "MINOR"].includes(kvp[field].toUpperCase())) {
                currQuery[field] = kvp[field].toUpperCase() + "S";
                return [...queryAcc, currQuery];
            } else if ([1, 2, "1", "2"].includes(kvp[field])) {
                if (kvp[field].toString() === "1") {
                    currQuery[field] = "MAJORS";
                } else if (kvp[field].toString() === "2") {
                    currQuery[field] = "MINORS";
                }
                return [...queryAcc, currQuery];
            } else {
                return [];
            }
        } else {
            currQuery[field] = kvp[field];
            return [...queryAcc, currQuery];
        }
    }, []);
}
