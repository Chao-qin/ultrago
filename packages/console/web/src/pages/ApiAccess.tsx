import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Alert, Button, Form, Input, Modal, Space, Tag, Typography, message } from "antd";
import { DeleteOutlined, KeyOutlined, PlusOutlined } from "@ant-design/icons";
import dayjs from "dayjs";
import { api } from "../lib/api";
import { PageShell } from "../components/PageShell";
import { PageTable } from "../components/PageTable";
import type { PublicApiKeyCreated, PublicApiKeyView } from "../lib/types";

export function ApiAccess() {
  const qc = useQueryClient();
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<PublicApiKeyCreated | null>(null);
  const [form] = Form.useForm<{ name: string }>();
  const keys = useQuery({ queryKey: ["public-api-keys"], queryFn: () => api.listPublicApiKeys(), refetchInterval: 10000 });

  const create = useMutation({
    mutationFn: (name: string) => api.createPublicApiKey(name),
    onSuccess: (result) => {
      setCreating(false);
      form.resetFields();
      setCreated(result);
      void qc.invalidateQueries({ queryKey: ["public-api-keys"] });
    },
    onError: (e: Error) => message.error(e.message),
  });

  const revoke = useMutation({
    mutationFn: (id: string) => api.revokePublicApiKey(id),
    onSuccess: () => {
      message.success("已吊销");
      void qc.invalidateQueries({ queryKey: ["public-api-keys"] });
    },
    onError: (e: Error) => message.error(e.message),
  });

  const activeKeys = useMemo(() => (keys.data ?? []).filter((key) => !key.revokedAt), [keys.data]);

  const columns = [
    {
      title: "名称",
      dataIndex: "name",
      render: (name: string, key: PublicApiKeyView) => (
        <Space size={8}>
          <Typography.Text strong>{name}</Typography.Text>
          {key.revokedAt && <Tag color="default">已吊销</Tag>}
        </Space>
      ),
    },
    { title: "前缀", dataIndex: "prefix", width: 180, render: (prefix: string) => <Typography.Text code>{prefix}…</Typography.Text> },
    {
      title: "最近使用",
      dataIndex: "lastUsedAt",
      width: 170,
      render: (value: string | null) => value ? dayjs(value).format("YYYY-MM-DD HH:mm:ss") : <Typography.Text type="secondary">从未使用</Typography.Text>,
    },
    { title: "创建时间", dataIndex: "createdAt", width: 170, render: (value: string) => dayjs(value).format("YYYY-MM-DD HH:mm:ss") },
    {
      title: "操作",
      width: 100,
      render: (_: unknown, key: PublicApiKeyView) => (
        <Button
          size="small"
          danger
          icon={<DeleteOutlined />}
          disabled={!!key.revokedAt}
          loading={revoke.isPending && revoke.variables === key.id}
          onClick={() =>
            Modal.confirm({
              title: `吊销密钥「${key.name}」？`,
              content: "吊销后使用该密钥的调用方会立即收到 401，且无法恢复。",
              okText: "吊销",
              okType: "danger",
              cancelText: "取消",
              onOk: () => revoke.mutateAsync(key.id),
            })
          }
        >
          吊销
        </Button>
      ),
    },
  ];

  return (
    <PageShell
      title="对外 API"
      subtitle="通过 /api/v1 暴露已开启的 Book 与流程，并用 API Key 鉴权"
      actions={
        <Button type="primary" icon={<PlusOutlined />} onClick={() => setCreating(true)}>
          新建密钥
        </Button>
      }
    >
      <Alert
        type="info"
        showIcon
        style={{ marginBottom: 16 }}
        message="调用方式"
        description={
          <div style={{ lineHeight: 1.9 }}>
            <div>列表：<code>GET /api/v1/books</code> · <code>GET /api/v1/flows</code></div>
            <div>触发：<code>POST /api/v1/books/:id/run</code> · <code>POST /api/v1/flows/:id/run</code>（body: <code>{`{"params": {...}}`}</code>）</div>
            <div>查询：<code>GET /api/v1/runs/:id</code> · <code>GET /api/v1/flow-runs/:id</code></div>
            <div>产物数据：<code>GET /api/v1/schema-records</code> · <code>GET /api/v1/schema-records/:id</code> · <code>GET /api/v1/schema-records/:id/content</code>（支持 <code>schemaName</code> / <code>source</code> / <code>sourcePrefix</code> / <code>limit</code> / <code>offset</code>）</div>
            <div>提交人工表单：<code>POST /api/v1/flow-runs/:id/form</code>（body: <code>{`{"nodeId": "...", "values": {...}}`}</code>）</div>
            <div>鉴权：<code>Authorization: Bearer &lt;API Key&gt;</code>。Book / 流程需在各自列表页打开「对外 API」开关；SchemaRecord 仅在所属 Book / 流程已暴露时可读。</div>
            <div>密钥管理接口只允许本机访问（<code>LoopbackGuard</code>）。</div>
          </div>
        }
      />
      <PageTable
        rowKey="id"
        size="middle"
        query={keys}
        dataSource={keys.data ?? []}
        columns={columns}
        pagination={false}
        empty={{ title: "还没有 API 密钥", description: "新建一把密钥，发给需要调用 /api/v1 的外部系统。" }}
      />
      <Typography.Paragraph type="secondary" style={{ marginTop: 12 }}>
        当前有 {activeKeys.length} 把启用中的密钥。
      </Typography.Paragraph>

      <Modal
        title="新建 API 密钥"
        open={creating}
        onCancel={() => setCreating(false)}
        onOk={() => form.submit()}
        okText="创建"
        confirmLoading={create.isPending}
        destroyOnClose
      >
        <Form form={form} layout="vertical" onFinish={(values) => create.mutate(values.name.trim())} requiredMark={false}>
          <Form.Item name="name" label="名称" rules={[{ required: true, whitespace: true, message: "请填写密钥名称" }]} extra="用来区分调用方，例如“营销系统”">
            <Input placeholder="例如：外部系统 A" maxLength={80} autoFocus />
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        title="密钥已创建"
        open={!!created}
        onCancel={() => setCreated(null)}
        footer={<Button type="primary" onClick={() => setCreated(null)}>我已保存</Button>}
      >
        <Alert
          type="warning"
          showIcon
          message="明文只显示这一次"
          description="关闭后无法再次查看，请立即保存到安全的密钥管理位置。"
          style={{ marginBottom: 12 }}
        />
        {created && (
          <Space direction="vertical" style={{ width: "100%" }} size={8}>
            <Typography.Text strong>{created.name}</Typography.Text>
            <Typography.Paragraph copyable={{ text: created.plaintext }} code style={{ wordBreak: "break-all" }}>
              {created.plaintext}
            </Typography.Paragraph>
          </Space>
        )}
      </Modal>
    </PageShell>
  );
}
