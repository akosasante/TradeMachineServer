import { AsyncLocalStorage } from "async_hooks";
import { context, ROOT_CONTEXT, trace } from "@opentelemetry/api";
import type { Context as TraceContext, ContextManager, SpanContext } from "@opentelemetry/api";
import { mock } from "jest-mock-extended";
import { Context, withTracing } from "../../../../../../src/api/routes/v2/utils/trpcHelpers";
import { createSpanFromRequest } from "../../../../../../src/utils/tracing";

jest.mock("../../../../../../src/utils/tracing", () => ({
    createSpanFromRequest: jest.fn(),
    finishSpanWithStatusCode: jest.fn(),
    addSpanAttributes: jest.fn(),
    addSpanEvent: jest.fn(),
}));

class TestContextManager implements ContextManager {
    private readonly STORAGE = new AsyncLocalStorage<TraceContext>();

    active(): TraceContext {
        return this.STORAGE.getStore() ?? ROOT_CONTEXT;
    }

    with<A extends unknown[], F extends (...args: A) => ReturnType<F>>(
        ctx: TraceContext,
        fn: F,
        thisArg?: ThisParameterType<F>,
        ...args: A
    ): ReturnType<F> {
        return this.STORAGE.run(ctx, () => fn.apply(thisArg, args));
    }

    bind<T>(_ctx: TraceContext, target: T): T {
        return target;
    }

    enable(): this {
        return this;
    }

    disable(): this {
        this.STORAGE.disable();
        return this;
    }
}

describe("withTracing", () => {
    afterEach(() => {
        context.disable();
        jest.clearAllMocks();
    });

    it("keeps the procedure span active across async work and exposes it for propagation", async () => {
        context.setGlobalContextManager(new TestContextManager().enable());
        const span = trace.wrapSpanContext({
            traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
            spanId: "00f067aa0ba902b7",
            traceFlags: 1,
        });
        jest.mocked(createSpanFromRequest).mockReturnValue({ span, context: ROOT_CONTEXT });
        const ctx: Context = mock<Context>();
        const handler = withTracing<undefined, SpanContext | undefined>(
            "trpc.trades.builder.createAndRequest",
            async () => {
                await Promise.resolve();
                return trace.getSpan(context.active())?.spanContext();
            }
        );

        const activeSpan = await handler({ input: undefined, ctx });
        expect(activeSpan).toEqual(span.spanContext());
        expect(trace.getSpan(context.active())).toBeUndefined();
    });
});
