import React, { useRef, useState } from 'react';
import { DeleteOutlined, PlusOutlined } from '@ant-design/icons';
import { Alert, Button, Col, Empty, Form, Input, Modal, Row, Select, Spin, Typography, message } from 'antd';
import request from '../utils/request';

interface ModelAlias {
  alias: string;
  model: string;
}

interface AliasConfig {
  revision: number;
  aliases: ModelAlias[];
  availableModels: string[];
}

const endpoint = '/api/admin/newapi/model-aliases';

const ModelAliasSettings: React.FC = () => {
  const [form] = Form.useForm<{ aliases: ModelAlias[] }>();
  const [confirm, confirmContext] = Modal.useModal();
  const [feedback, feedbackContext] = message.useMessage();
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [config, setConfig] = useState<AliasConfig>();
  const [error, setError] = useState('');
  const loadSequence = useRef(0);

  const load = async () => {
    const sequence = ++loadSequence.current;
    setLoading(true);
    setError('');
    try {
      const next = await request<AliasConfig>(endpoint, { alert: false });
      if (sequence !== loadSequence.current) return;
      setConfig(next);
      form.setFieldsValue({ aliases: next.aliases });
    } catch (err) {
      if (sequence === loadSequence.current) setError(err instanceof Error ? err.message : '读取模型别名失败');
    } finally {
      if (sequence === loadSequence.current) setLoading(false);
    }
  };

  const close = () => {
    loadSequence.current += 1;
    setOpen(false);
  };

  const save = async () => {
    if (!config || saving) return;
    const values = await form.validateFields().catch(() => undefined);
    if (!values) return;

    const aliases = values.aliases.map(({ alias, model }) => ({ alias: alias.trim(), model }));
    const next = new Map(aliases.map(({ alias, model }) => [alias, model]));
    setSaving(true);
    setError('');
    try {
      if (config.aliases.some(({ alias, model }) => next.get(alias) !== model)) {
        const accepted = await confirm.confirm({
          title: '更新已有模型别名？',
          content: '保存后立即生效。使用被删除别名的调用会失败，修改过的别名会转到新的模型。',
          okText: '确认保存',
          cancelText: '返回检查'
        });
        if (!accepted) return;
      }
      await request(endpoint, { method: 'PUT', data: { revision: config.revision, aliases }, alert: false });
      feedback.success('模型别名已保存');
      setOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存模型别名失败');
    } finally {
      setSaving(false);
    }
  };

  const options = (config?.availableModels || []).map((model) => ({ value: model, label: model }));
  return (
    <>
      {confirmContext}
      {feedbackContext}
      <Button onClick={() => { setOpen(true); setConfig(undefined); void load(); }}>模型别名配置</Button>
      <Modal
        title="模型别名配置"
        open={open}
        width={680}
        okText="保存配置"
        cancelText="取消"
        confirmLoading={saving}
        okButtonProps={{ disabled: loading || !config }}
        cancelButtonProps={{ disabled: saving }}
        maskClosable={false}
        onOk={() => void save()}
        onCancel={() => { if (!saving) close(); }}
        styles={{ body: { maxHeight: '65vh', overflowY: 'auto', overflowX: 'hidden' } }}
      >
        <Typography.Paragraph type="secondary">为上游模型设定调用名称，保存后立即生效。</Typography.Paragraph>
        {error && (
          <Alert
            type="error"
            showIcon
            message={error}
            style={{ marginBottom: 16 }}
            action={<Button size="small" disabled={loading || saving} onClick={() => void load()}>重新加载</Button>}
          />
        )}
        <Spin spinning={loading}>
          <Form form={form} layout="vertical" disabled={saving || loading} initialValues={{ aliases: [] }}>
            {config && (
              <Form.List name="aliases">
                {(fields, { add, remove }) => (
                  <>
                    {!fields.length && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有模型别名" />}
                    {fields.map(({ key, name }, index) => (
                      <Row key={key} gutter={12} align="top">
                        <Col xs={20} sm={9}>
                          <Form.Item
                            label="调用别名"
                            name={[name, 'alias']}
                            required
                            rules={[{
                              validator: (_, value: string | undefined) => value?.trim() && /^[^\s,]+$/.test(value.trim())
                                ? Promise.resolve()
                                : Promise.reject(new Error('请填写别名，名称中不能有空格或逗号'))
                            }]}
                          >
                            <Input placeholder="例如 fast-chat" />
                          </Form.Item>
                        </Col>
                        <Col xs={{ span: 24, order: 3 }} sm={{ span: 12, order: 2 }}>
                          <Form.Item label="上游模型" name={[name, 'model']} rules={[{ required: true, message: '请选择上游模型' }]}>
                            <Select showSearch options={options} placeholder="选择已启用的模型" />
                          </Form.Item>
                        </Col>
                        <Col xs={{ span: 4, order: 2 }} sm={{ span: 3, order: 3 }} style={{ paddingTop: 30 }}>
                          <Button icon={<DeleteOutlined />} aria-label={`移除第 ${index + 1} 行别名`} onClick={() => remove(name)} />
                        </Col>
                      </Row>
                    ))}
                    <Button icon={<PlusOutlined />} onClick={() => add()}>添加别名</Button>
                  </>
                )}
              </Form.List>
            )}
          </Form>
        </Spin>
      </Modal>
    </>
  );
};

export default ModelAliasSettings;
