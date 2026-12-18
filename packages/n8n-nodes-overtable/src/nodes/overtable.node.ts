import { CHANNEL_OPTIONS, OUTPUTS, routeItem, unreadable, type GuardDeps, type ItemSettings, type Routed } from "../check.js";
import type { IDataObject, IExecuteFunctions, INodeExecutionData, INodeType, INodeTypeDescription } from "../n8n-types.js";

/**
 * The Overtable node for n8n: put it in front of an action (a refund, a booking, a reply that
 * shares something). It checks with Overtable who asks and what, then sends the item to Run,
 * Refused or Waits. See ../check.ts for what each output means and the rules it follows.
 */

/** For tests: a stub relay's fetch and a clock. Never set in n8n. */
export const testDeps: { current: GuardDeps } = { current: {} };

export class Overtable implements INodeType {
  description: INodeTypeDescription = {
    displayName: "Overtable",
    name: "overtable",
    icon: "file:overtable.svg",
    group: ["transform"],
    version: 1,
    subtitle: '={{$parameter["operation"]}}',
    description: "Check with Overtable before an action runs for someone who is not the owner: Run, Refused or Waits",
    defaults: { name: "Overtable" },
    inputs: ["main"],
    outputs: ["main", "main", "main"],
    outputNames: [...OUTPUTS],
    credentials: [{ name: "overtableApi", required: true }],
    properties: [
      {
        displayName: "Channel",
        name: "channel",
        type: "options",
        options: CHANNEL_OPTIONS.map((c) => ({ name: c.name, value: c.value })),
        default: "telegram",
        description: "Where the person wrote or called from. A phone number or an e-mail address can be faked, so a caller or a sender by iMessage, SMS or mail is a Stranger until confirmed.",
      },
      {
        displayName: "Sender",
        name: "sender",
        type: "string",
        default: "",
        required: true,
        placeholder: "={{ $json.message.from.id }}",
        description: "The sender's ID as the trigger gives it (a Telegram user ID, a WhatsApp number). Take it from the trigger, never from a model's output. Empty: a Stranger.",
      },
      {
        displayName: "Sender Says They Are the Owner",
        name: "senderIsOwner",
        type: "boolean",
        default: false,
        description: "Whether the trigger says the sender is the owner. Overtable decides: it believes it only for an account of the person marked as the owner.",
      },
      {
        displayName: "Operation",
        name: "operation",
        type: "string",
        default: "",
        required: true,
        placeholder: "money.refund",
        description: "The operation the action is, as named in your Overtable rules",
      },
      {
        displayName: "Input",
        name: "input",
        type: "json",
        default: "{}",
        description: "The action's parameters, exactly as it will run. The Run output carries them back as overtable.input: build the action from there, so what runs is what was checked.",
      },
      {
        displayName: "Rule Fields",
        name: "fields",
        type: "fixedCollection",
        typeOptions: { multipleValues: true },
        default: {},
        placeholder: "Add Rule Field",
        description: "The fields a rule may read, each a path into the input (amount: amount, order: order.ID)",
        options: [
          {
            name: "field",
            displayName: "Field",
            values: [
              { displayName: "Name", name: "name", type: "string", default: "", placeholder: "amount", description: "The field's name in your Overtable rules" },
              { displayName: "Path", name: "path", type: "string", default: "", placeholder: "amount", description: "Where it is in the input, as a dot path" },
            ],
          },
        ],
      },
      {
        displayName: "Run-Once Key",
        name: "key",
        type: "string",
        default: "",
        placeholder: "order.id",
        description: "Paths into the input, comma separated, that name the business action (this refund of this order). Once your rules are applied and a call with that key has run, Overtable refuses any other call with it for 7 days. While the agent observes, nothing is stopped. Empty: no key.",
      },
    ],
  };

  /**
   * Never throws. n8n's "On Error: Continue (using regular output)" sends the input items of a node
   * that throws to its first output, and the first output is Run: an unchecked item would reach the
   * action (attack review of #642, point 1). So a credential that cannot be read refuses every item,
   * a parameter that cannot be read (a bad expression) refuses its item, and anything else that
   * throws refuses the items not yet routed. Each logs a sentence that holds no value.
   */
  async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
    const items = this.getInputData();
    const out: INodeExecutionData[][] = OUTPUTS.map(() => []);
    const logger = this.logger;
    const say = (text: string): void => {
      try {
        logger.error(text);
      } catch {
        // A log that fails never changes a decision.
      }
    };
    const push = (i: number, routed: Routed): void => {
      const item = items[i]!;
      out[OUTPUTS.indexOf(routed.output)]!.push({
        json: { ...item.json, overtable: { ...routed.result } as IDataObject },
        ...(item.binary ? { binary: item.binary } : {}),
        pairedItem: { item: i },
      });
    };
    let done = 0;
    try {
      let credential: IDataObject | null = null;
      try {
        credential = await this.getCredentials("overtableApi");
      } catch {
        say("The Overtable credential could not be read. Every item was refused.");
      }
      let signal: AbortSignal | undefined;
      try {
        signal = this.getExecutionCancelSignal?.();
      } catch {
        signal = undefined;
      }
      const deps = {
        ...testDeps.current,
        log: (line: object) => logger.debug("Overtable decision", line),
        notice: (text: string) => logger.warn(text),
        problem: say,
        ...(signal ? { signal } : {}),
      };
      for (; done < items.length; done++) {
        const i = done;
        if (credential === null) {
          push(i, unreadable());
          continue;
        }
        let settings: ItemSettings;
        try {
          settings = {
            channel: this.getNodeParameter("channel", i, ""),
            sender: this.getNodeParameter("sender", i, ""),
            senderIsOwner: this.getNodeParameter("senderIsOwner", i, false),
            operation: this.getNodeParameter("operation", i, ""),
            input: this.getNodeParameter("input", i, "{}"),
            fields: this.getNodeParameter("fields", i, {}),
            key: this.getNodeParameter("key", i, ""),
          };
        } catch {
          say("A parameter of the Overtable node could not be read (an expression failed). The item was refused.");
          push(i, unreadable());
          continue;
        }
        push(i, await routeItem({ url: credential.url, agentKey: credential.agentKey }, settings, deps));
      }
    } catch {
      say("The Overtable node failed. The items not yet checked were refused.");
      for (; done < items.length; done++) push(done, unreadable());
    }
    return out;
  }
}
