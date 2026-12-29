import type { ReactNode } from "react";
import type { Status } from "../../src/workflow.ts";
import { STATUS } from "./api.ts";

export const Field = ({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) => (
  <label className="field"><span>{label}</span>{children}{hint && <small>{hint}</small>}</label>
);
export const ErrorText = ({ children }: { children?: string | undefined }) => (children ? <p className="error" role="alert">{children}</p> : null);
export const Pill = ({ status }: { status: Status }) => <span className={`pill ${status}`}>{STATUS[status]}</span>;
export const Urgent = ({ urgency }: { urgency: string }) => (urgency === "urgent" ? <span className="pill urgent">Urgent</span> : null);
