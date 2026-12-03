import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  identity: {type:String, required:true, unique:true},
  fingerprint:String, spreadsheetId:String, tab:String, sheetRow:Number, visible:Boolean,
  candidateName:String, candidateEmail:String, companyName:String,
  interviewDate:Date, interviewTime:String, technology:String, rounds:[String],
  sheetQuestions:[String], questions:[String]
}, {timestamps:true});
schema.index({spreadsheetId:1,sheetRow:1,visible:1});
schema.index({candidateEmail:1,interviewDate:1});
export default mongoose.model('QuestionSheetInterview',schema);
