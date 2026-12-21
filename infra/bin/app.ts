import { App } from 'aws-cdk-lib';
import { addStages } from '../lib/stages';

addStages(new App());
