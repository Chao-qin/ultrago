import { useEffect, useMemo, useState } from "react";
import { Alert, Button, Input, InputNumber, Space, Typography, message } from "antd";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import { manualInputOf, resolveManualFields, validateManualValues } from "../lib/types";
import type { FlowNode, FlowNodeRunRow, ManualField, ManualNodeConfig } from "../lib/types";
import { BcpSelect } from "./BcpSelect";

function parseInputs(json: string | null): unknown {
  if (!json) return undefined;
  try {
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}

function initialValues(fields: ManualField[]): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const field of fields) {
    if (field.defaultValue !== undefined) values[field.name] = field.defaultValue;
  }
  return values;
}

function FieldControl({
  field,
  value,
  onChange,
}: {
  field: ManualField;
  value: unknown;
  onChange: (next: unknown) => void;
}) {
  if (field.options && field.options.length > 0) {
    return (
      <BcpSelect
        style={{ width: "100%" }}
        value={value === undefined || value === null ? undefined : String(value)}
        placeholder="请选择"
        options={field.options.map((option) => ({ value: option, label: option }))}
        onChange={(next) => onChange(next)}
      />
    );
  }
  if (field.type === "number") {
    return (
      <InputNumber
        style={{ width: "100%" }}
        value={typeof value === "number" ? value : undefined}
        onChange={(next) => onChange(next ?? undefined)}
      />
    );
  }
  if (field.type === "text") {
    return (
      <Input.TextArea
        autoSize={{ minRows: 2, maxRows: 8 }}
        value={value === undefined || value === null ? "" : String(value)}
        onChange={(event) => onChange(event.target.value)}
      />
    );
  }
  return (
    <Input
      value={value === undefined || value === null ? "" : String(value)}
      onChange={(event) => onChange(event.target.value)}
    />
  );
}

/**
 * The form a paused manual node waits on.
 *
 * Fields come from the same shared resolver the submit endpoint validates
 * against: static config for a fixed form, or `fieldsFrom` pulled from this
 * row's preserved input for a per-product form.
 */
export function ManualInputForm({
  runId,
  node,
  flowNode,
}: {
  runId: string;
  node: FlowNodeRunRow;
  flowNode: FlowNode | undefined;
}) {
  const qc = useQueryClient();
  // The run detail re-renders on every poll (and passes a freshly parsed graph),
  // so identity-keyed memos would rebuild `fields` each time and the effect
  // below would wipe what the operator is typing. Key the memo on the CONTENT
  // instead: equal config/input means the same fields, and the form state stays.
  const configKey = useMemo(() => JSON.stringify(flowNode?.config ?? {}), [flowNode?.config]);
  const config = useMemo(() => JSON.parse(configKey) as ManualNodeConfig, [configKey]);
  const context = useMemo(() => manualInputOf(parseInputs(node.inputJson)), [node.inputJson]);
  const fields = useMemo(() => resolveManualFields(config, context), [config, context]);
  const [values, setValues] = useState<Record<string, unknown>>(() => initialValues(fields));

  useEffect(() => {
    setValues(initialValues(fields));
  }, [node.id, fields]);

  const submit = useMutation({
    mutationFn: (payload: Record<string, unknown>) => api.submitFlowRunInput(runId, node.id, payload),
    onSuccess: () => {
      message.success("已提交，流程继续执行");
      void qc.invalidateQueries({ queryKey: ["flow-run", runId] });
    },
    onError: (error: Error) => message.error(error.message),
  });

  const onSubmit = () => {
    const checked = validateManualValues(fields, values);
    if (checked.errors.length > 0) {
      message.error(checked.errors[0]);
      return;
    }
    submit.mutate(checked.values);
  };

  return (
    <Space direction="vertical" size={12} style={{ width: "100%" }}>
      <Alert
        type="info"
        showIcon
        message={config.title || "等待人工填写"}
        description={config.description || "填写并提交后，流程会自动从这里继续执行。"}
      />
      {fields.length === 0 ? (
        <Typography.Text type="secondary">本次没有需要填写的字段（请检查字段来源路径或节点配置）。</Typography.Text>
      ) : (
        fields.map((field) => (
          <div key={field.name}>
            <div style={{ marginBottom: 4 }}>
              <Typography.Text strong>{field.label || field.name}</Typography.Text>
              {field.required && <span style={{ color: "var(--c-bad, #ff4d4f)", marginLeft: 4 }}>*</span>}
              <Typography.Text type="secondary" style={{ fontSize: 11, marginLeft: 6 }}>
                <code>{field.name}</code>
              </Typography.Text>
            </div>
            <FieldControl
              field={field}
              value={values[field.name]}
              onChange={(next) => setValues((current) => ({ ...current, [field.name]: next }))}
            />
            {(field.hint || field.description) && (
              <Typography.Text type="secondary" style={{ fontSize: 11, display: "block", marginTop: 4 }}>
                {field.hint || field.description}
              </Typography.Text>
            )}
          </div>
        ))
      )}
      {fields.length > 0 && (
        <Button type="primary" loading={submit.isPending} onClick={onSubmit} block>
          提交并继续
        </Button>
      )}
    </Space>
  );
}
