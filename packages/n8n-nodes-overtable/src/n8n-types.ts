/**
 * The part of n8n's node API this package uses, written out here so the package depends on no n8n
 * package at run time (n8n's verification guidelines: "Ensure that your package does not include any
 * external dependencies", https://docs.n8n.io/connect/create-nodes/build-your-node/reference/verification-guidelines.md).
 * The names and shapes follow the `n8n-workflow` package's interfaces, narrowed to what this node
 * uses. Checked on 2 December 2026 against n8n-workflow 3.4.1, outside this repository: the node's
 * description and the credential are assignable to its `INodeTypeDescription` and `ICredentialType`,
 * its `execute` to `INodeType["execute"]`, and its `IExecuteFunctions` to the ones below.
 *
 * - A programmatic-style node is a class with a `description` and an `execute()` that "creates and
 *   returns an instance of INodeExecutionData" (https://docs.n8n.io/connect/create-nodes/build-your-node/reference/base-files/programmatic-style-execute-method.md),
 *   one array of items per output, and "You must include input and output item pairing information
 *   in the data you return" (same page).
 * - A credential is a class with `name`, `displayName`, `properties`, an `authenticate` of type
 *   "generic" for a header, and a `test` request
 *   (https://docs.n8n.io/connect/create-nodes/build-your-node/reference/credentials-files.md).
 */

export type GenericValue = string | object | number | boolean | undefined | null;
export interface IDataObject {
  [key: string]: IDataObject | GenericValue | GenericValue[] | IDataObject[];
}

export interface IBinaryData {
  [key: string]: string | number | undefined;
  data: string;
  mimeType: string;
}

/** An item as n8n hands it to `execute()`: only what this node reads. */
export interface InputItem {
  json: IDataObject;
  binary?: { [key: string]: IBinaryData };
}

/** An item as the node returns it. */
export interface INodeExecutionData {
  [key: string]: IDataObject | { [key: string]: IBinaryData } | { item: number; input?: number } | Array<{ item: number; input?: number }> | number | string | undefined;
  json: IDataObject;
  binary?: { [key: string]: IBinaryData };
  pairedItem?: { item: number; input?: number } | Array<{ item: number; input?: number }> | number;
}

export interface INodePropertyOptions {
  name: string;
  value: string | number | boolean;
  description?: string;
}

export interface INodeProperties {
  displayName: string;
  name: string;
  type: "string" | "number" | "boolean" | "options" | "json" | "collection" | "fixedCollection" | "notice";
  /** A value, or `{}` for a collection. */
  default: string | number | boolean | null | { [key: string]: never };
  description?: string;
  hint?: string;
  placeholder?: string;
  required?: boolean;
  noDataExpression?: boolean;
  options?: Array<INodePropertyOptions | INodeProperties | { name: string; displayName: string; values: INodeProperties[] }>;
  typeOptions?: { password?: boolean; multipleValues?: boolean; minValue?: number; maxValue?: number };
}

export interface INodeTypeDescription {
  displayName: string;
  name: string;
  icon: `file:${string}.svg`;
  group: Array<"transform" | "input" | "output" | "trigger" | "schedule" | "organization">;
  version: number;
  subtitle?: string;
  description: string;
  defaults: { name: string };
  /** n8n's NodeConnectionTypes.Main is the string "main". */
  inputs: Array<"main">;
  outputs: Array<"main">;
  outputNames: string[];
  credentials: Array<{ name: string; required: boolean }>;
  properties: INodeProperties[];
}

export interface Logger {
  debug(message: string, meta?: object): void;
  info(message: string, meta?: object): void;
  warn(message: string, meta?: object): void;
  error(message: string, meta?: object): void;
}

/** The functions n8n binds as `this` in `execute()`. Only the ones this node calls. */
export interface IExecuteFunctions {
  getInputData(): InputItem[];
  getNodeParameter(name: string, itemIndex: number, fallbackValue?: unknown): unknown;
  getCredentials(type: string, itemIndex?: number): Promise<IDataObject>;
  getExecutionCancelSignal?(): AbortSignal | undefined;
  logger: Logger;
}

export interface INodeType {
  description: INodeTypeDescription;
  execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]>;
}

export interface ICredentialType {
  name: string;
  displayName: string;
  documentationUrl?: string;
  properties: INodeProperties[];
  authenticate: { type: "generic"; properties: { headers: Record<string, string> } };
  test: { request: { baseURL: string; url: string; method: "GET" | "POST"; body?: IDataObject } };
}
