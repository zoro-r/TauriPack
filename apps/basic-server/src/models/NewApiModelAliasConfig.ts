import mongoose, { Schema, type Model } from 'mongoose';

export interface NewApiModelAlias {
  alias: string;
  model: string;
}

interface NewApiModelAliasConfig {
  _id: string;
  aliases: NewApiModelAlias[];
  revision: number;
  updatedBy: mongoose.Types.ObjectId;
}

const aliasSchema = new Schema<NewApiModelAlias>({
  alias: { type: String, required: true },
  model: { type: String, required: true }
}, { _id: false });

const configSchema = new Schema<NewApiModelAliasConfig>({
  _id: { type: String, required: true },
  aliases: { type: [aliasSchema], default: [] },
  revision: { type: Number, required: true },
  updatedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true }
}, { timestamps: true });

const NewApiModelAliasConfigModel: Model<NewApiModelAliasConfig> =
  mongoose.models.NewApiModelAliasConfig || mongoose.model('NewApiModelAliasConfig', configSchema);

export default NewApiModelAliasConfigModel;
