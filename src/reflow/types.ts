// ─── Base Document ────────────────────────────────────────────────────────────

export interface Document<T> {
  docId: string;    // Unique identifier
  docType: string;  // Document type discriminator
  data: T;
}

// ─── Settlement Task ──────────────────────────────────────────────────────────

export type TaskType =
  | "marginCheck"
  | "fundTransfer"
  | "disbursement"
  | "complianceScreen"
  | "reconciliation"
  | "regulatoryHold";

export interface SettlementTaskData {
  taskReference: string;          // e.g. "STL-20240115-001"
  tradeOrderId: string;           // Parent trade order
  settlementChannelId: string;    // Which channel processes this task

  // Timing
  startDate: string;              // ISO 8601 UTC
  endDate: string;                // ISO 8601 UTC
  durationMinutes: number;        // Total processing time required

  // Constraints
  isRegulatoryHold: boolean;      // Cannot be rescheduled if true
  dependsOnTaskIds: string[];     // All must complete before this task starts

  // Classification
  taskType: TaskType;

  // @upgrade (bonus) prep time before actual processing begins
  prepTimeMinutes?: number;
}

export type SettlementTask = Document<SettlementTaskData> & { docType: "settlementTask" };

// ─── Settlement Channel ───────────────────────────────────────────────────────

export interface OperatingHours {
  dayOfWeek: number;  // 0–6, Sunday = 0
  startHour: number;  // 0–23 UTC
  endHour: number;    // 0–23 UTC
}

export interface BlackoutWindow {
  startDate: string;  // ISO 8601 UTC
  endDate: string;    // ISO 8601 UTC
  reason?: string;    // e.g. "Fed settlement system maintenance"
}

export interface SettlementChannelData {
  name: string;                       // e.g. "Domestic Wire Desk", "FX Settlement"
  operatingHours: OperatingHours[];   // Market windows per day of week
  blackoutWindows: BlackoutWindow[];  // Maintenance / regulatory blocked periods
}

export type SettlementChannel = Document<SettlementChannelData> & { docType: "settlementChannel" };

// ─── Trade Order ──────────────────────────────────────────────────────────────

export interface TradeOrderData {
  tradeOrderNumber: string;  // e.g. "TRD-20240115-042"
  instrumentId: string;      // Security or asset identifier
  quantity: number;
  settlementDate: string;    // Target settlement date ISO 8601 (T+1, T+2, etc.)
}

export type TradeOrder = Document<TradeOrderData> & { docType: "tradeOrder" };

// ─── Reflow I/O ───────────────────────────────────────────────────────────────

export interface ReflowInput {
  settlementTasks: SettlementTask[];
  settlementChannels: SettlementChannel[];
  tradeOrders: TradeOrder[];
}

/** Describes a single task that was moved during reflow */
export interface TaskChange {
  taskId: string;
  taskReference: string;
  oldStartDate: string;
  newStartDate: string;
  oldEndDate: string;
  newEndDate: string;
  deltaMinutes: number;   // How much it shifted (positive = delayed)
  reason: string;         // Human-readable explanation
}

// ─── Optimization Metrics ─────────────────────────────────────────────────────

export interface ChannelUtilization {
  channelId: string;
  channelName: string;
  /** Total operating minutes available across the schedule window */
  availableMinutes: number;
  /** Total minutes the channel is occupied by scheduled tasks */
  occupiedMinutes: number;
  /** occupiedMinutes / availableMinutes expressed as 0–1 */
  utilizationRate: number;
}

export interface SlaBreach {
  taskId: string;
  taskReference: string;
  taskType: TaskType;
  /** The trade's target settlement date */
  settlementDate: string;
  /** The rescheduled end date */
  newEndDate: string;
  /** How many minutes past the settlement date the task now finishes */
  breachMinutes: number;
}

export interface CriticalPathNode {
  taskId: string;
  taskReference: string;
  taskType: TaskType;
  /** Earliest possible finish time, given all upstream constraints */
  earliestFinish: string;
  /** Total float: how much this task could slip before delaying the overall chain end */
  floatMinutes: number;
  /** Whether this task is on the critical path (float === 0) */
  isCritical: boolean;
}

export interface OptimizationMetrics {
  /** Total minutes of delay introduced across all changed tasks (sum of positive deltas) */
  totalDelayMinutes: number;
  /** Number of tasks that were rescheduled */
  tasksAffected: number;
  /** Per-channel utilization for the schedule window */
  channelUtilization: ChannelUtilization[];
  /** Tasks whose new end date exceeds their trade's target settlement date */
  slaBreaches: SlaBreach[];
  /** CPM analysis: earliest finish and float for every task */
  criticalPath: CriticalPathNode[];
}

export interface ReflowResult {
  updatedTasks: SettlementTask[];   // Full updated task list with new dates
  changes: TaskChange[];            // Only tasks that were actually moved
  explanation: string;              // Summary of what the reflow did and why
  metrics: OptimizationMetrics;     // Utilization, SLA breaches, critical path
}
